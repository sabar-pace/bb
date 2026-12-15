import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  createEventId,
  findProjectEnvironmentByHostPath,
  getEnvironment,
  getLatestThreadSequence,
  getThread,
  updateThread,
} from "@bb/db";
import { threadScope, type Thread } from "@bb/domain";
import {
  THREAD_MOVE_TARGET_NOT_EMPTY,
  type ThreadMovePackResult,
  type ThreadMoveUnpackResult,
} from "@bb/host-daemon-contract";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { assertEnvironmentPathAvailable } from "../environments/path-admission.js";
import { callHostOnlineRpcForWork } from "../hosts/online-rpc.js";
import { findHostDataDir } from "../lib/entity-lookup.js";
import {
  normalizeDirectoryPath,
  provisionUnmanagedEnvironmentForPath,
  resolveReadyEnvironment,
  validateDirectoryPath,
  type ReadyEnvironment,
} from "./thread-environment-directory.js";
import {
  appendThreadEventInTransaction,
  requireDispatchableProviderThreadId,
} from "./thread-events.js";
import { stopThreadForCurrentState } from "./thread-lifecycle.js";
import { suppliedWorkspacePathRefusal } from "./workspace-path-claims.js";

export const THREAD_MOVE_OPERATION = "thread_move";

/** Providers whose session files a move carries. */
const SESSION_CARRYING_PROVIDERS = new Set(["claude-code"]);

const PACK_TIMEOUT_MS = 60 * 60 * 1000;
const UNPACK_TIMEOUT_MS = 60 * 60 * 1000;

export interface MoveThreadArgs {
  thread: Thread;
  targetHostId: string;
  /** Folder on the target machine; defaults to the thread's current path. */
  targetPath: string | null;
  /** Sync an existing checkout at the target path instead of refusing. */
  replace: boolean;
  /** Stop a running turn first instead of refusing. */
  stop: boolean;
}

export interface MoveThreadResult {
  fromHostId: string;
  toHostId: string;
  fromPath: string;
  toPath: string;
  environmentId: string;
  sizeBytes: number;
  fileCount: number;
  removedCount: number;
  sessionMoved: boolean;
}

/** An archive in flight between the two machines of one move. */
interface ThreadMoveSlot {
  moveId: string;
  threadId: string;
  sourceHostId: string;
  targetHostId: string;
  path: string;
  sha256: string | null;
  sizeBytes: number | null;
}

const activeMoves = new Map<string, ThreadMoveSlot>();
const movingThreads = new Set<string>();

/**
 * Where the server keeps an uploaded archive. The server's own machine runs a
 * daemon that shares this data dir and uses <dataDir>/thread-moves for its pack
 * and unpack work, so the server must keep its copy elsewhere.
 */
export function threadMoveArchivePath(dataDir: string, moveId: string): string {
  return join(dataDir, "thread-move-archives", moveId, "archive.tar");
}

export function threadMoveArchiveRoute(moveId: string): string {
  return `/internal/thread-moves/${moveId}/archive`;
}

export type ThreadMoveSlotLookup =
  | { outcome: "found"; slot: ThreadMoveSlot }
  | { outcome: "forbidden" }
  | { outcome: "not_found" };

/** The source machine of a move may upload its archive, once. */
export function resolveThreadMoveUpload(
  moveId: string,
  hostId: string,
): ThreadMoveSlotLookup {
  const slot = activeMoves.get(moveId);
  if (slot === undefined || slot.sha256 !== null) return { outcome: "not_found" };
  if (slot.sourceHostId !== hostId) return { outcome: "forbidden" };
  return { outcome: "found", slot };
}

/** The target machine of a move may download the uploaded archive. */
export function resolveThreadMoveDownload(
  moveId: string,
  hostId: string,
): ThreadMoveSlotLookup {
  const slot = activeMoves.get(moveId);
  if (slot === undefined || slot.sha256 === null) return { outcome: "not_found" };
  if (slot.targetHostId !== hostId) return { outcome: "forbidden" };
  return { outcome: "found", slot };
}

export function recordThreadMoveUpload(
  moveId: string,
  upload: { sha256: string; sizeBytes: number },
): void {
  const slot = activeMoves.get(moveId);
  if (slot === undefined) return;
  slot.sha256 = upload.sha256;
  slot.sizeBytes = upload.sizeBytes;
}

function conflict(code: string, message: string): ApiError {
  return new ApiError(409, code, message);
}

/** A target folder that already has files is the caller's choice to make, not a machine fault. */
function targetRefusal(error: unknown): ApiError | null {
  if (
    error instanceof ApiError &&
    error.body.code === THREAD_MOVE_TARGET_NOT_EMPTY
  ) {
    return conflict(
      THREAD_MOVE_TARGET_NOT_EMPTY,
      `${error.message} Pass replace (bb thread move --replace) to overwrite it; ignored files such as node_modules are kept.`,
    );
  }
  return null;
}

function refuseUnlessMovable(thread: Thread): void {
  if (thread.deletedAt !== null) {
    throw conflict("invalid_request", "A deleted thread cannot be moved.");
  }
  if (thread.archivedAt !== null) {
    throw conflict("invalid_request", "Unarchive the thread before moving it.");
  }
}

async function settleThread(
  deps: AppDeps,
  thread: Thread,
  environment: { id: string; hostId: string },
  stop: boolean,
): Promise<void> {
  if (thread.status === "idle" || thread.status === "pending") return;
  if (thread.status === "error") return;
  if (!stop) {
    throw conflict(
      "thread_busy",
      `The thread is ${thread.status}. Wait for its turn to finish, or move it with stop to stop the turn first.`,
    );
  }
  await stopThreadForCurrentState(deps, thread, environment, {
    requireStopped: true,
  });
}

function requireStillSettled(deps: AppDeps, threadId: string): Thread {
  const latest = getThread(deps.db, threadId);
  if (latest === null || latest.deletedAt !== null) {
    throw conflict("invalid_request", "The thread was deleted during the move.");
  }
  if (!["idle", "pending", "error"].includes(latest.status)) {
    throw conflict(
      "thread_busy",
      "A turn started while the thread was being packed, so the move was cancelled. Nothing changed; move it again when the turn finishes.",
    );
  }
  return latest;
}

async function targetEnvironment(
  deps: AppDeps,
  args: { thread: Thread; hostId: string; path: string },
): Promise<ReadyEnvironment> {
  const existing = findProjectEnvironmentByHostPath(
    deps.db,
    args.thread.projectId,
    args.hostId,
    args.path,
  );
  if (existing) {
    if (existing.heldBy !== null && existing.heldBy.startsWith("plugin:")) {
      throw conflict(
        "workspace_busy",
        `${args.path} on the target machine is held by ${existing.heldBy.slice("plugin:".length)}.`,
      );
    }
    const ready = resolveReadyEnvironment(existing);
    if ("failure" in ready) throw conflict("workspace_busy", ready.failure);
    return ready;
  }
  const provisioned = await provisionUnmanagedEnvironmentForPath(deps, {
    hostId: args.hostId,
    path: args.path,
    thread: args.thread,
  });
  if ("success" in provisioned) {
    const text = provisioned.contentItems
      .map((item) => ("text" in item ? item.text : ""))
      .join(" ");
    throw new ApiError(502, "invalid_request", text);
  }
  return provisioned;
}

function attachMovedEnvironment(
  deps: AppDeps,
  args: {
    thread: Thread;
    fromEnvironmentId: string;
    fromHostId: string;
    fromPath: string;
    target: ReadyEnvironment;
    moveId: string;
    sessionMoved: boolean;
  },
): void {
  const changed = deps.db.transaction(
    (tx): boolean => {
      const latest = getThread(tx, args.thread.id);
      if (latest === null || latest.deletedAt !== null) {
        throw conflict("invalid_request", "The thread was deleted during the move.");
      }
      if (latest.environmentId !== args.fromEnvironmentId) {
        throw conflict(
          "invalid_request",
          "The thread's environment changed during the move. Nothing was repointed; move it again.",
        );
      }
      updateThread(tx, deps.hub, latest.id, {
        environmentId: args.target.id,
      });
      appendThreadEventInTransaction(tx, {
        threadId: latest.id,
        environmentId: args.target.id,
        type: "system/operation",
        scope: threadScope(),
        data: {
          operation: THREAD_MOVE_OPERATION,
          operationId: createEventId(),
          status: "completed",
          message: `Moved this thread to ${args.target.path} on another machine`,
          metadata: {
            moveId: args.moveId,
            previousEnvironmentId: args.fromEnvironmentId,
            previousHostId: args.fromHostId,
            previousPath: args.fromPath,
            nextEnvironmentId: args.target.id,
            nextHostId: args.target.hostId,
            nextPath: args.target.path,
            sessionMoved: args.sessionMoved,
          },
        },
      });
      return true;
    },
    { behavior: "immediate" },
  );
  if (changed) {
    deps.hub.notifyThread(args.thread.id, ["events-appended"], {
      timelineSequence: getLatestThreadSequence(deps.db, {
        threadId: args.thread.id,
      }),
      eventTypes: ["system/operation"],
    });
  }
}

/**
 * Move a thread to another machine: pack its working tree and agent session
 * on the current machine, unpack them on the target, and repoint the thread at
 * an environment there. The next turn resumes the same provider session on the
 * target. The source machine keeps its copy.
 */
export async function moveThread(
  deps: AppDeps,
  args: MoveThreadArgs,
): Promise<MoveThreadResult> {
  const { thread } = args;
  refuseUnlessMovable(thread);
  if (thread.environmentId === null) {
    throw conflict("invalid_request", "The thread has no environment to move yet.");
  }
  const source = getEnvironment(deps.db, thread.environmentId);
  if (!source) {
    throw conflict("invalid_request", "The thread's environment no longer exists.");
  }
  const ready = resolveReadyEnvironment(source);
  if ("failure" in ready) throw conflict("invalid_request", ready.failure);

  const toPath = normalizeDirectoryPath(args.targetPath ?? ready.path);
  const pathFailure = validateDirectoryPath(toPath);
  if (pathFailure) throw new ApiError(400, "invalid_request", pathFailure);
  if (args.targetHostId === ready.hostId && toPath === ready.path) {
    throw conflict("invalid_request", "The thread is already on that machine and folder.");
  }

  const sessionId = requireDispatchableProviderThreadId(deps, thread.id);
  if (sessionId !== null && !SESSION_CARRYING_PROVIDERS.has(thread.providerId)) {
    throw conflict(
      "invalid_request",
      `Moving a ${thread.providerId} thread would leave its session behind; only Claude Code threads carry their session for now. Clear its context first to move just the files.`,
    );
  }

  if (movingThreads.has(thread.id)) {
    throw conflict("thread_busy", "This thread is already moving.");
  }
  movingThreads.add(thread.id);

  const moveId = `mv_${randomBytes(12).toString("hex")}`;
  const archivePath = threadMoveArchivePath(deps.config.dataDir, moveId);
  try {
    assertEnvironmentPathAvailable(deps, {
      hostId: args.targetHostId,
      path: toPath,
      threadId: thread.id,
    });
    if (
      findProjectEnvironmentByHostPath(
        deps.db,
        thread.projectId,
        args.targetHostId,
        toPath,
      ) === undefined
    ) {
      const refusal = suppliedWorkspacePathRefusal(deps.db, {
        dataDir: findHostDataDir(deps, args.targetHostId),
        hostId: args.targetHostId,
        path: toPath,
        projectId: thread.projectId,
      });
      if (refusal !== null) throw conflict("workspace_busy", refusal);
    }

    await settleThread(deps, thread, { id: ready.id, hostId: ready.hostId }, args.stop);

    activeMoves.set(moveId, {
      moveId,
      threadId: thread.id,
      sourceHostId: ready.hostId,
      targetHostId: args.targetHostId,
      path: archivePath,
      sha256: null,
      sizeBytes: null,
    });

    const packed = (await callHostOnlineRpcForWork(deps, {
      hostId: ready.hostId,
      timeoutMs: PACK_TIMEOUT_MS,
      command: {
        type: "thread_move.pack",
        moveId,
        workspacePath: ready.path,
        claudeSessionId: sessionId,
        uploadPath: threadMoveArchiveRoute(moveId),
      },
    })) as ThreadMovePackResult;
    const uploaded = activeMoves.get(moveId);
    if (uploaded?.sha256 !== packed.sha256) {
      throw new ApiError(
        502,
        "invalid_request",
        "The source machine reported an archive the server did not receive.",
      );
    }

    if (sessionId !== null && !packed.claudeSessionIncluded) {
      throw conflict(
        "provider_session_unavailable",
        "The thread's Claude Code session file was not found on its machine, so the target could not resume it. Nothing changed.",
      );
    }

    const settled = requireStillSettled(deps, thread.id);

    const unpacked = await callHostOnlineRpcForWork(deps, {
      hostId: args.targetHostId,
      timeoutMs: UNPACK_TIMEOUT_MS,
      command: {
        type: "thread_move.unpack",
        moveId,
        targetPath: toPath,
        replace: args.replace,
        claudeSessionId: sessionId,
        archive: {
          downloadPath: threadMoveArchiveRoute(moveId),
          sha256: packed.sha256,
          sizeBytes: packed.sizeBytes,
        },
      },
    }).then(
      (result) => result as ThreadMoveUnpackResult,
      (error: unknown) => {
        throw targetRefusal(error) ?? error;
      },
    );

    const target = await targetEnvironment(deps, {
      thread: settled,
      hostId: args.targetHostId,
      path: toPath,
    });
    const sessionMoved = sessionId !== null && unpacked.claudeSessionRestored;
    attachMovedEnvironment(deps, {
      thread: settled,
      fromEnvironmentId: ready.id,
      fromHostId: ready.hostId,
      fromPath: ready.path,
      target,
      moveId,
      sessionMoved,
    });

    return {
      fromHostId: ready.hostId,
      toHostId: args.targetHostId,
      fromPath: ready.path,
      toPath: target.path,
      environmentId: target.id,
      sizeBytes: packed.sizeBytes,
      fileCount: unpacked.fileCount,
      removedCount: unpacked.removedCount,
      sessionMoved,
    };
  } finally {
    activeMoves.delete(moveId);
    movingThreads.delete(thread.id);
    await rm(dirname(archivePath), {
      recursive: true,
      force: true,
    });
  }
}
