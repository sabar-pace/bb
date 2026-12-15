import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { create, extract, list, replace } from "tar";
import {
  THREAD_MOVE_ARCHIVE_MAX_BYTES,
  THREAD_MOVE_CLAUDE_PREFIX,
  THREAD_MOVE_WORKSPACE_PREFIX,
  type ThreadMovePackResult,
  type ThreadMoveUnpackResult,
} from "@bb/host-daemon-contract";
import {
  CommandDispatchError,
  type CommandOf,
} from "../command-dispatch-support.js";
import type { FetchFn } from "../server-client.js";
import { downloadVerifiedFile } from "../server-move/download.js";

const execFileAsync = promisify(execFile);

export const THREAD_MOVE_FAILED = "thread_move_failed";
export const THREAD_MOVE_TARGET_NOT_EMPTY = "thread_move_target_not_empty";

type PackCommand = CommandOf<"thread_move.pack">;
type UnpackCommand = CommandOf<"thread_move.unpack">;

export interface ThreadMoveServiceOptions {
  dataDir: string;
  serverUrl: string;
  hostKey: string;
  serverHeaders: Record<string, string>;
  fetchFn?: FetchFn;
  /** Environment the agent CLIs run with; CLAUDE_CONFIG_DIR is read from it. */
  env?: NodeJS.ProcessEnv;
}

/** Claude Code names a project folder after its cwd, with every character
 * other than a letter or digit replaced by "-". */
export function claudeProjectDirName(workspacePath: string): string {
  return workspacePath.replace(/[^a-zA-Z0-9]/gu, "-");
}

export function claudeConfigDir(env: NodeJS.ProcessEnv): string {
  return resolve(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 512 * 1024 * 1024,
    encoding: "utf8",
  });
  return stdout;
}

async function pathKind(
  path: string,
): Promise<"file" | "directory" | "other" | null> {
  try {
    const stats = await lstat(path);
    if (stats.isDirectory()) return "directory";
    if (stats.isFile()) return "file";
    return "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Files git would carry: tracked plus untracked-but-not-ignored, that exist. */
async function listGitWorkingFiles(workspacePath: string): Promise<string[]> {
  const output = await git(workspacePath, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);
  const unique = [...new Set(output.split("\0").filter((p) => p.length > 0))];
  const present: string[] = [];
  for (const relative of unique) {
    if ((await pathKind(join(workspacePath, relative))) !== null) {
      present.push(relative);
    }
  }
  return present;
}

async function findClaudeSession(
  configDir: string,
  sessionId: string,
): Promise<{ projectDir: string; entries: string[] } | null> {
  const projectsDir = join(configDir, "projects");
  let projects: string[];
  try {
    projects = await readdir(projectsDir);
  } catch {
    return null;
  }
  for (const project of projects) {
    const projectDir = join(projectsDir, project);
    // Match the exact session file, never a subagent transcript.
    if ((await pathKind(join(projectDir, `${sessionId}.jsonl`))) !== "file") {
      continue;
    }
    const entries = [`${sessionId}.jsonl`];
    if ((await pathKind(join(projectDir, sessionId))) === "directory") {
      entries.push(sessionId);
    }
    return { projectDir, entries };
  }
  return null;
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

function moveFailure(message: string, cause?: unknown): CommandDispatchError {
  const detail =
    cause === undefined
      ? ""
      : `: ${cause instanceof Error ? cause.message : String(cause)}`;
  return new CommandDispatchError(THREAD_MOVE_FAILED, `${message}${detail}`);
}

export class ThreadMoveService {
  private readonly fetchFn: FetchFn;

  constructor(private readonly options: ThreadMoveServiceOptions) {
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private moveDir(moveId: string): string {
    return join(this.options.dataDir, "thread-moves", moveId);
  }

  private env(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  async pack(command: PackCommand): Promise<ThreadMovePackResult> {
    const workspacePath = resolve(command.workspacePath);
    if ((await pathKind(workspacePath)) !== "directory") {
      throw moveFailure(`${workspacePath} is not a directory on this machine`);
    }
    const moveDir = this.moveDir(command.moveId);
    await mkdir(moveDir, { recursive: true });
    const archivePath = join(moveDir, "pack.tar");
    await rm(archivePath, { force: true });

    let fileCount = 0;
    try {
      fileCount = await this.writeWorkspace(workspacePath, archivePath);
    } catch (error) {
      throw moveFailure(`Could not pack ${workspacePath}`, error);
    }

    let claudeSessionIncluded = false;
    if (command.claudeSessionId !== null) {
      const session = await findClaudeSession(
        claudeConfigDir(this.env()),
        command.claudeSessionId,
      );
      if (session !== null) {
        await replace(
          {
            file: archivePath,
            cwd: session.projectDir,
            portable: true,
            prefix: THREAD_MOVE_CLAUDE_PREFIX,
          },
          session.entries,
        );
        claudeSessionIncluded = true;
      }
    }

    try {
      const { size } = await stat(archivePath);
      if (size > THREAD_MOVE_ARCHIVE_MAX_BYTES) {
        throw moveFailure(
          `The packed thread is ${size} bytes, over the ${THREAD_MOVE_ARCHIVE_MAX_BYTES} byte limit`,
        );
      }
      const sha256 = await sha256File(archivePath);
      await this.upload(command.uploadPath, archivePath, size, sha256);
      return { sha256, sizeBytes: size, fileCount, claudeSessionIncluded };
    } finally {
      await rm(moveDir, { recursive: true, force: true });
    }
  }

  /** Packs the working tree under the workspace prefix; returns entry count. */
  private async writeWorkspace(
    workspacePath: string,
    archivePath: string,
  ): Promise<number> {
    const dotGit = await pathKind(join(workspacePath, ".git"));
    if (dotGit === null) {
      // Not a git checkout: carry the whole directory.
      const entries = await readdir(workspacePath);
      await create(
        {
          file: archivePath,
          cwd: workspacePath,
          portable: true,
          prefix: THREAD_MOVE_WORKSPACE_PREFIX,
        },
        entries.length > 0 ? entries : ["."],
      );
      return entries.length;
    }

    const files = await listGitWorkingFiles(workspacePath);
    if (dotGit === "directory") {
      await create(
        {
          file: archivePath,
          cwd: workspacePath,
          portable: true,
          prefix: THREAD_MOVE_WORKSPACE_PREFIX,
        },
        [".git", ...files],
      );
      return files.length;
    }

    // A linked worktree: its .git is a file pointing into the main repository.
    // Carry a standalone repository instead: the shared git directory (objects,
    // refs, config) without other worktrees' state, then this worktree's own
    // HEAD and index over it.
    const commonDir = (
      await git(workspacePath, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ])
    ).trim();
    const gitDir = (
      await git(workspacePath, ["rev-parse", "--absolute-git-dir"])
    ).trim();
    await create(
      {
        file: archivePath,
        cwd: commonDir,
        portable: true,
        prefix: `${THREAD_MOVE_WORKSPACE_PREFIX}/.git`,
        filter: (path) => !/^(\.\/)?worktrees(\/|$)/u.test(path),
      },
      ["."],
    );
    const ownState: string[] = [];
    for (const name of ["HEAD", "index", "ORIG_HEAD", "MERGE_HEAD"]) {
      if ((await pathKind(join(gitDir, name))) === "file") ownState.push(name);
    }
    if (ownState.length > 0) {
      await replace(
        {
          file: archivePath,
          cwd: gitDir,
          portable: true,
          prefix: `${THREAD_MOVE_WORKSPACE_PREFIX}/.git`,
        },
        ownState,
      );
    }
    if (files.length > 0) {
      await replace(
        {
          file: archivePath,
          cwd: workspacePath,
          portable: true,
          prefix: THREAD_MOVE_WORKSPACE_PREFIX,
        },
        files,
      );
    }
    return files.length;
  }

  private async upload(
    uploadPath: string,
    archivePath: string,
    sizeBytes: number,
    sha256: string,
  ): Promise<void> {
    const response = await this.fetchFn(
      new URL(uploadPath, this.options.serverUrl).toString(),
      {
        method: "PUT",
        headers: {
          ...this.options.serverHeaders,
          authorization: `Bearer ${this.options.hostKey}`,
          "content-type": "application/x-tar",
          "content-length": String(sizeBytes),
          "x-bb-artifact-sha256": sha256,
        },
        body: Readable.toWeb(createReadStream(archivePath)) as ReadableStream,
        duplex: "half",
      } as RequestInit,
    );
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw moveFailure(
        `The server refused the packed thread (${response.status})${text ? `: ${text}` : ""}`,
      );
    }
  }

  async unpack(command: UnpackCommand): Promise<ThreadMoveUnpackResult> {
    const targetPath = resolve(command.targetPath);
    const targetKind = await pathKind(targetPath);
    if (targetKind !== null && targetKind !== "directory") {
      throw moveFailure(`${targetPath} exists and is not a directory`);
    }
    const targetEntries =
      targetKind === "directory" ? await readdir(targetPath) : [];
    if (targetEntries.length > 0 && !command.replace) {
      throw new CommandDispatchError(
        THREAD_MOVE_TARGET_NOT_EMPTY,
        `${targetPath} already has files. Move with replace to sync it to the thread's working tree.`,
      );
    }

    const moveDir = this.moveDir(command.moveId);
    await mkdir(moveDir, { recursive: true });
    const archivePath = join(moveDir, "unpack.tar");
    try {
      await downloadVerifiedFile({
        fetchFn: this.fetchFn,
        url: new URL(
          command.archive.downloadPath,
          this.options.serverUrl,
        ).toString(),
        headers: {
          ...this.options.serverHeaders,
          authorization: `Bearer ${this.options.hostKey}`,
        },
        destinationPath: archivePath,
        expectedSha256: command.archive.sha256,
        expectedSizeBytes: command.archive.sizeBytes,
        maxSizeBytes: THREAD_MOVE_ARCHIVE_MAX_BYTES,
        signal: AbortSignal.timeout(60 * 60 * 1000),
        onProgress: () => undefined,
      });

      // Files the old checkout carried, to remove what the thread no longer has.
      let previousFiles: string[] = [];
      if (targetEntries.length > 0) {
        const dotGit = await pathKind(join(targetPath, ".git"));
        if (dotGit !== null) {
          previousFiles = await listGitWorkingFiles(targetPath).catch(() => []);
          await rm(join(targetPath, ".git"), { recursive: true, force: true });
        }
      }

      const workspacePrefix = `${THREAD_MOVE_WORKSPACE_PREFIX}/`;
      const claudePrefix = `${THREAD_MOVE_CLAUDE_PREFIX}/`;
      const carried = new Set<string>();
      let sawClaudeSession = false;
      await list({
        file: archivePath,
        onReadEntry: (entry) => {
          const path = entry.path.replace(/\/$/u, "");
          if (path.startsWith(workspacePrefix)) {
            carried.add(path.slice(workspacePrefix.length));
          } else if (
            path === `${claudePrefix}${command.claudeSessionId ?? ""}.jsonl`
          ) {
            sawClaudeSession = true;
          }
        },
      });

      await mkdir(targetPath, { recursive: true });
      await extract({
        file: archivePath,
        cwd: targetPath,
        strip: 1,
        filter: (path) => path.startsWith(workspacePrefix),
      });

      let removedCount = 0;
      for (const relative of previousFiles) {
        if (carried.has(relative)) continue;
        await unlink(join(targetPath, relative)).catch(() => undefined);
        removedCount += 1;
      }

      let claudeSessionRestored = false;
      if (command.claudeSessionId !== null && sawClaudeSession) {
        const projectDir = join(
          claudeConfigDir(this.env()),
          "projects",
          claudeProjectDirName(targetPath),
        );
        await mkdir(projectDir, { recursive: true });
        await extract({
          file: archivePath,
          cwd: projectDir,
          strip: 1,
          filter: (path) => path.startsWith(claudePrefix),
        });
        claudeSessionRestored = true;
      }

      const fileCount = [...carried].filter(
        (path) => path.length > 0 && !path.startsWith(".git/") && path !== ".git",
      ).length;
      return { fileCount, removedCount, claudeSessionRestored };
    } finally {
      await rm(moveDir, { recursive: true, force: true });
    }
  }
}
