import {
  appendStoredThreadEventsInTransaction,
  createThread,
  findProjectEnvironmentByHostPath,
  findProviderThreadOwners,
  getEnvironment,
  getThread,
  releaseProviderThreadClaimsInTransaction,
  setThreadExecutionOverride,
} from "@bb/db";
import { threadScope, type Thread } from "@bb/domain";
import type { AdoptHistoryTurn } from "@bb/server-contract";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { requireProject } from "../lib/entity-lookup.js";
import { resolveSystemProviderModels } from "../system/execution-options.js";
import { runThreadLifecycleInTransaction } from "./lifecycle/run.js";
import { loadThreadExecutionDefaults } from "./project-execution-defaults.js";
import {
  adoptHistoryTitle,
  buildAdoptHistoryEvents,
} from "./thread-adopt-history.js";
import { archiveThreadAndChildren } from "./thread-archive.js";
import {
  normalizeDirectoryPath,
  provisionUnmanagedEnvironmentForPath,
  resolveReadyEnvironment,
  validateDirectoryPath,
  type ReadyEnvironment,
} from "./thread-environment-directory.js";
import { requireEnvironmentPlacementHost } from "./thread-environment-placement.js";
import {
  appendThreadEventInTransaction,
  createClientTurnRequestId,
} from "./thread-events.js";
import { resolveExistingThreadPermissionMode } from "./thread-execution-plan.js";
import { stopThreadForCurrentState } from "./thread-lifecycle.js";
import { scheduleThreadProvisioningAdvance } from "./thread-provisioning.js";
import {
  createThreadStartup,
  saveThreadProvisionContext,
} from "./thread-startup-store.js";

const ADOPTABLE_PROVIDERS = new Set(["claude-code", "codex", "acp-grok"]);

export interface AdoptThreadArgs {
  createdByUserId: string;
  projectId: string;
  hostId: string;
  path: string;
  providerId: string;
  sessionId: string;
  title: string | null;
  model: string | null;
  history: readonly AdoptHistoryTurn[];
  replace: boolean;
}

async function resolveAdoptModel(
  deps: AppDeps,
  args: {
    hostId: string;
    path: string;
    providerId: string;
    model: string | null;
  },
): Promise<string> {
  if (args.model !== null) return args.model;
  const catalog = await resolveSystemProviderModels(deps, {
    cwd: args.path,
    hostId: args.hostId,
    providerId: args.providerId,
  });
  const model =
    catalog.models.find((candidate) => candidate.isDefault)?.model ??
    catalog.models[0]?.model;
  if (model === undefined) {
    const reason =
      catalog.modelLoadError === null
        ? ""
        : ` (${catalog.modelLoadError.detail ?? catalog.modelLoadError.code})`;
    throw new ApiError(
      409,
      "invalid_request",
      `Could not find a default model for ${args.providerId} on that machine${reason}. Pass a model.`,
    );
  }
  return model;
}

function requireAdoptableProvider(deps: AppDeps, providerId: string): void {
  const registration = deps.providerRegistry.get(providerId);
  if (registration === null) {
    throw new ApiError(
      400,
      "invalid_request",
      `Unknown provider "${providerId}".`,
    );
  }
  if (deps.providerRegistry.disabledProviderIds().has(providerId)) {
    throw new ApiError(
      409,
      "provider_disabled",
      `Provider "${providerId}" is disabled. Enable it with \`bb provider enable ${providerId}\`.`,
    );
  }
  if (!ADOPTABLE_PROVIDERS.has(providerId)) {
    throw new ApiError(
      400,
      "invalid_request",
      `${registration.info.displayName} sessions can't be adopted yet. Adoptable providers: ${[...ADOPTABLE_PROVIDERS].join(", ")}.`,
    );
  }
}

function requireClaimableSession(
  deps: AppDeps,
  args: AdoptThreadArgs,
): string[] {
  const owners = findProviderThreadOwners(
    deps.db,
    { hostId: args.hostId, providerId: args.providerId },
    args.sessionId,
  );
  if (owners.length === 0) return owners;
  let live: string | null = null;
  for (const threadId of owners) {
    const thread = getThread(deps.db, threadId);
    if (!thread || thread.deletedAt !== null) continue;
    live = thread.id;
    if (args.replace && thread.status !== "idle" && thread.status !== "error") {
      throw new ApiError(
        409,
        "invalid_request",
        `bb thread ${thread.id} is still using that session. Wait for it to finish or stop it, then try again.`,
      );
    }
  }
  if (args.replace) return owners;
  throw new ApiError(
    409,
    "invalid_request",
    live === null
      ? `That session belonged to bb thread ${owners.join(", ")}, which was deleted. Pass --replace to adopt it into a new thread.`
      : `That session already belongs to bb thread ${live}. Open it with \`bb tui ${live}\`, or pass --replace to adopt it into a new thread and archive that one.`,
  );
}

async function releaseOwnerSessions(
  deps: AppDeps,
  threadIds: readonly string[],
): Promise<void> {
  for (const threadId of threadIds) {
    const thread = getThread(deps.db, threadId);
    if (!thread || thread.deletedAt !== null || thread.environmentId === null) {
      continue;
    }
    const environment = getEnvironment(deps.db, thread.environmentId);
    if (!environment) continue;
    await stopThreadForCurrentState(
      deps,
      thread,
      { id: environment.id, hostId: environment.hostId },
      { requireStopped: true },
    );
  }
}

async function environmentForPath(
  deps: AppDeps,
  args: { projectId: string; hostId: string; path: string },
): Promise<ReadyEnvironment> {
  const existing = findProjectEnvironmentByHostPath(
    deps.db,
    args.projectId,
    args.hostId,
    args.path,
  );
  if (existing) {
    const ready = resolveReadyEnvironment(existing);
    if ("failure" in ready) {
      throw new ApiError(409, "workspace_busy", ready.failure);
    }
    return ready;
  }
  const provisioned = await provisionUnmanagedEnvironmentForPath(deps, {
    hostId: args.hostId,
    path: args.path,
    thread: { projectId: args.projectId },
  });
  if ("success" in provisioned) {
    const text = provisioned.contentItems
      .map((item) => ("text" in item ? item.text : ""))
      .join(" ");
    throw new ApiError(502, "invalid_request", text);
  }
  return provisioned;
}

export async function adoptThread(
  deps: AppDeps,
  input: AdoptThreadArgs,
): Promise<Thread> {
  const path = normalizeDirectoryPath(input.path);
  const pathProblem = validateDirectoryPath(path);
  if (pathProblem !== null) {
    throw new ApiError(400, "invalid_request", pathProblem);
  }
  const args = { ...input, path };
  requireProject(deps.db, args.projectId);
  requireEnvironmentPlacementHost(deps, args.hostId);
  requireAdoptableProvider(deps, args.providerId);
  requireClaimableSession(deps, args);

  const model = await resolveAdoptModel(deps, args);
  const environment = await environmentForPath(deps, args);
  await releaseOwnerSessions(deps, requireClaimableSession(deps, args));

  const { replacedThreadIds, threadId } = deps.db.transaction(
    (tx) => {
      const owners = requireClaimableSession(deps, args);
      releaseProviderThreadClaimsInTransaction(tx, {
        providerThreadId: args.sessionId,
        threadIds: owners,
      });
      const thread = createThread(deps.db, deps.hub, {
        projectId: args.projectId,
        createdByUserId: args.createdByUserId,
        environmentId: environment.id,
        providerId: args.providerId,
        title: args.title,
        titleFallback:
          adoptHistoryTitle(args.history) ??
          `Adopted ${args.providerId} session ${args.sessionId}`,
        status: "pending",
      });
      setThreadExecutionOverride(deps.db, {
        threadId: thread.id,
        modelOverride: model,
      });
      const defaults = loadThreadExecutionDefaults(deps, thread);
      appendStoredThreadEventsInTransaction(
        tx,
        buildAdoptHistoryEvents(
          {
            environmentId: environment.id,
            execution: {
              model,
              permissionMode: resolveExistingThreadPermissionMode(
                deps,
                thread.id,
              ),
              reasoningLevel: defaults.reasoningLevel,
              serviceTier: defaults.serviceTier,
              source: "client/turn/requested",
            },
            path: args.path,
            sessionId: args.sessionId,
            threadId: thread.id,
          },
          args.history,
        ),
      );
      appendThreadEventInTransaction(tx, {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: args.sessionId,
        type: "thread/identity",
        scope: threadScope(),
        data: { providerThreadId: args.sessionId },
      });
      const prepared = runThreadLifecycleInTransaction(
        { db: tx, hub: deps.hub, logger: deps.logger },
        thread.id,
        { type: "provisioning.started" },
      );
      if (prepared.refusal !== null) {
        throw new ApiError(
          409,
          "invalid_request",
          `The new thread could not start provisioning (${prepared.refusal}).`,
        );
      }
      saveThreadProvisionContext({
        replace: true,
        db: tx,
        threadId: thread.id,
        context: createThreadStartup({
          clientRequestId: createClientTurnRequestId(),
          environmentIntent: { type: "reuse", environmentId: environment.id },
          execution: null,
          fork: null,
          input: [],
          initiator: "user",
          seedWithoutRun: true,
          titleProvided: args.title !== null,
        }),
      });
      return { replacedThreadIds: owners, threadId: thread.id };
    },
    { behavior: "immediate" },
  );

  for (const replacedThreadId of replacedThreadIds) {
    const replaced = getThread(deps.db, replacedThreadId);
    if (
      replaced &&
      replaced.deletedAt === null &&
      replaced.archivedAt === null
    ) {
      archiveThreadAndChildren(deps, { parentThread: replaced });
    }
  }
  scheduleThreadProvisioningAdvance(deps, threadId);
  const thread = getThread(deps.db, threadId);
  if (!thread) {
    throw new ApiError(500, "internal_error", "Adopted thread was not created");
  }
  return thread;
}
