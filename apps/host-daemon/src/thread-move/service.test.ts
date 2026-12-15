import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FetchFn } from "../server-client.js";
import { CommandDispatchError } from "../command-dispatch-support.js";
import { THREAD_MOVE_TARGET_NOT_EMPTY } from "@bb/host-daemon-contract";
import { claudeProjectDirName, ThreadMoveService } from "./service.js";

const SESSION_ID = "6f0c2a52-9d3e-4f6b-8a1d-2b7c9e4f1a30";
const MOVE_ID = "move_test_0001";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  });
}

/** A server that keeps one uploaded archive and serves it back. */
function fakeServer(): { fetchFn: FetchFn; uploads: number } {
  const state = { archive: null as Buffer | null, uploads: 0 };
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (init?.method === "PUT") {
      const chunks: Buffer[] = [];
      for await (const chunk of init.body as unknown as AsyncIterable<Uint8Array>) {
        chunks.push(Buffer.from(chunk));
      }
      state.archive = Buffer.concat(chunks);
      state.uploads += 1;
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith("/archive") && state.archive !== null) {
      return new Response(new Uint8Array(state.archive), {
        status: 200,
        headers: { "content-length": String(state.archive.byteLength) },
      });
    }
    return new Response("not found", { status: 404 });
  }) as FetchFn;
  return {
    fetchFn,
    get uploads() {
      return state.uploads;
    },
  };
}

describe("ThreadMoveService", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "bb-thread-move-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function services(server: { fetchFn: FetchFn }) {
    const make = (name: string) =>
      new ThreadMoveService({
        dataDir: join(root, `${name}-data`),
        serverUrl: "http://server.test",
        hostKey: "key",
        serverHeaders: {},
        fetchFn: server.fetchFn,
        env: { CLAUDE_CONFIG_DIR: join(root, `${name}-claude`) },
      });
    return { source: make("a"), target: make("b") };
  }

  async function sourceRepo(): Promise<string> {
    const repo = join(root, "a-repo");
    await mkdir(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    await writeFile(join(repo, ".gitignore"), "node_modules/\n");
    await writeFile(join(repo, "tracked.txt"), "v1\n");
    await writeFile(join(repo, "deleted-later.txt"), "x\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    await writeFile(join(repo, "tracked.txt"), "v2 uncommitted\n");
    await writeFile(join(repo, "untracked.txt"), "new\n");
    await mkdir(join(repo, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(repo, "node_modules", "pkg", "index.js"), "ignored\n");
    return repo;
  }

  async function claudeSession(configDir: string, cwd: string): Promise<void> {
    const project = join(configDir, "projects", claudeProjectDirName(cwd));
    await mkdir(join(project, SESSION_ID, "subagents"), { recursive: true });
    await writeFile(join(project, `${SESSION_ID}.jsonl`), '{"type":"user"}\n');
    await writeFile(
      join(project, SESSION_ID, "subagents", "agent-1.jsonl"),
      '{"type":"assistant"}\n',
    );
    await writeFile(join(project, "other-session.jsonl"), "{}\n");
  }

  async function packAndUnpack(args: {
    workspacePath: string;
    targetPath: string;
    replace?: boolean;
  }) {
    const server = fakeServer();
    const { source, target } = services(server);
    const packed = await source.pack({
      type: "thread_move.pack",
      moveId: MOVE_ID,
      workspacePath: args.workspacePath,
      claudeSessionId: SESSION_ID,
      uploadPath: `/internal/thread-moves/${MOVE_ID}/archive`,
    });
    const unpacked = await target.unpack({
      type: "thread_move.unpack",
      moveId: MOVE_ID,
      targetPath: args.targetPath,
      replace: args.replace ?? false,
      claudeSessionId: SESSION_ID,
      archive: {
        downloadPath: `/internal/thread-moves/${MOVE_ID}/archive`,
        sha256: packed.sha256,
        sizeBytes: packed.sizeBytes,
      },
    });
    return { packed, unpacked, server };
  }

  it("carries the working tree, git history and Claude session, not ignored files", async () => {
    const repo = await sourceRepo();
    await claudeSession(join(root, "a-claude"), repo);
    const targetPath = join(root, "b-repo");

    const { packed, unpacked } = await packAndUnpack({
      workspacePath: repo,
      targetPath,
    });

    expect(packed.claudeSessionIncluded).toBe(true);
    expect(unpacked.claudeSessionRestored).toBe(true);
    expect(await readFile(join(targetPath, "tracked.txt"), "utf8")).toBe(
      "v2 uncommitted\n",
    );
    expect(await readFile(join(targetPath, "untracked.txt"), "utf8")).toBe(
      "new\n",
    );
    await expect(readdir(join(targetPath, "node_modules"))).rejects.toThrow();
    expect(git(targetPath, "log", "--format=%s").trim()).toBe("init");
    expect(git(targetPath, "status", "--porcelain").trimEnd().split("\n").sort()).toEqual(
      [" M tracked.txt", "?? untracked.txt"],
    );

    const project = join(root, "b-claude", "projects", claudeProjectDirName(targetPath));
    expect(await readdir(project)).toEqual([SESSION_ID, `${SESSION_ID}.jsonl`].sort());
    expect(
      await readFile(join(project, SESSION_ID, "subagents", "agent-1.jsonl"), "utf8"),
    ).toBe('{"type":"assistant"}\n');
  });

  it("refuses a non-empty target unless replacing", async () => {
    const repo = await sourceRepo();
    const targetPath = join(root, "b-repo");
    await mkdir(targetPath, { recursive: true });
    await writeFile(join(targetPath, "stray.txt"), "x");

    await expect(
      packAndUnpack({ workspacePath: repo, targetPath }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof CommandDispatchError &&
        error.code === THREAD_MOVE_TARGET_NOT_EMPTY,
    );
  });

  it("syncs an older checkout on replace and keeps its ignored files", async () => {
    // The laptop's old copy: same repo, an older state, plus node_modules.
    const repo = await sourceRepo();
    const oldCopy = join(root, "b-repo");
    git(root, "clone", "-q", repo, oldCopy);
    await mkdir(join(oldCopy, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(oldCopy, "node_modules", "pkg", "index.js"), "kept\n");
    await writeFile(join(oldCopy, "stale-untracked.txt"), "stale\n");

    // On the box the thread deleted a tracked file and committed.
    git(repo, "rm", "-q", "deleted-later.txt");
    git(repo, "commit", "-q", "-m", "second");

    const { unpacked } = await packAndUnpack({
      workspacePath: repo,
      targetPath: oldCopy,
      replace: true,
    });

    expect(unpacked.removedCount).toBe(2);
    expect(git(oldCopy, "log", "--format=%s").trim().split("\n")).toEqual([
      "second",
      "init",
    ]);
    await expect(readFile(join(oldCopy, "deleted-later.txt"))).rejects.toThrow();
    await expect(readFile(join(oldCopy, "stale-untracked.txt"))).rejects.toThrow();
    expect(
      await readFile(join(oldCopy, "node_modules", "pkg", "index.js"), "utf8"),
    ).toBe("kept\n");
    expect(await readFile(join(oldCopy, "tracked.txt"), "utf8")).toBe(
      "v2 uncommitted\n",
    );
  });

  it("turns a linked worktree into a standalone checkout", async () => {
    const repo = await sourceRepo();
    git(repo, "commit", "-q", "-am", "base");
    const worktree = join(root, "a-worktree");
    git(repo, "worktree", "add", "-q", "-b", "feature", worktree);
    await writeFile(join(worktree, "feature.txt"), "wip\n");
    const targetPath = join(root, "b-repo");

    await packAndUnpack({ workspacePath: worktree, targetPath });

    expect(git(targetPath, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(
      "feature",
    );
    expect(git(targetPath, "status", "--porcelain").trim()).toBe(
      "?? feature.txt",
    );
    expect(git(targetPath, "worktree", "list").trim().split("\n")).toHaveLength(1);
  });
});
