import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claudeProjectDirName,
  findLocalProviderSession,
  type LocalSessionEnv,
} from "../provider-sessions.js";

const FOLDER = "/work/demo";

let home: string;
let sessionEnv: LocalSessionEnv;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "bb-provider-sessions-"));
  sessionEnv = { env: {}, homeDir: home };
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function writeAt(file: string, text: string, mtimeMs: number) {
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, text);
  await utimes(file, mtimeMs / 1000, mtimeMs / 1000);
}

describe("findLocalProviderSession", () => {
  it("finds Claude Code sessions by id or the newest one, only in the folder's project", async () => {
    const projectDir = join(
      home,
      ".claude",
      "projects",
      claudeProjectDirName(FOLDER),
    );
    await writeAt(join(projectDir, "old.jsonl"), "{}\n", 1_000_000);
    await writeAt(join(projectDir, "new.jsonl"), "{}\n", 2_000_000);
    await writeAt(
      join(home, ".claude", "projects", "-elsewhere", "other.jsonl"),
      "{}\n",
      3_000_000,
    );

    expect(
      await findLocalProviderSession({
        providerId: "claude-code",
        folder: FOLDER,
        sessionId: null,
        sessionEnv,
      }),
    ).toEqual({
      kind: "found",
      session: { sessionId: "new", lastActivityAt: 2_000_000 },
    });
    expect(
      await findLocalProviderSession({
        providerId: "claude-code",
        folder: FOLDER,
        sessionId: "old",
        sessionEnv,
      }),
    ).toMatchObject({ kind: "found", session: { sessionId: "old" } });
    expect(
      await findLocalProviderSession({
        providerId: "claude-code",
        folder: FOLDER,
        sessionId: "other",
        sessionEnv,
      }),
    ).toMatchObject({
      kind: "missing",
      detail: expect.stringContaining("different folder"),
    });
  });

  it("finds Codex sessions from rollout files and refuses one from another folder", async () => {
    const day = join(home, ".codex", "sessions", "2026", "12", "23");
    const meta = (id: string, cwd: string) =>
      `${JSON.stringify({ type: "session_meta", payload: { id, cwd } })}\n`;
    await writeAt(
      join(day, "rollout-2026-12-23T10-00-00-aaa.jsonl"),
      meta("aaa", FOLDER),
      1_000_000,
    );
    await writeAt(
      join(day, "rollout-2026-12-23T11-00-00-bbb.jsonl"),
      meta("bbb", "/work/other"),
      2_000_000,
    );

    expect(
      await findLocalProviderSession({
        providerId: "codex",
        folder: FOLDER,
        sessionId: null,
        sessionEnv,
      }),
    ).toMatchObject({ kind: "found", session: { sessionId: "aaa" } });
    expect(
      await findLocalProviderSession({
        providerId: "codex",
        folder: FOLDER,
        sessionId: "bbb",
        sessionEnv,
      }),
    ).toMatchObject({
      kind: "missing",
      detail: expect.stringContaining("/work/other"),
    });
  });

  it("reads Grok Build sessions from `grok sessions list`", async () => {
    const runGrok = async () =>
      "SESSION ID                            CREATED     UPDATED     SOURCE      SUMMARY\n" +
      "4a0f05d1-b4ce-4226-b29b-3f46e53a08af  2026-12-23  2026-12-23  local       (no summary)\n";
    const result = await findLocalProviderSession({
      providerId: "acp-grok",
      folder: FOLDER,
      sessionId: null,
      sessionEnv: { ...sessionEnv, runGrok },
    });
    expect(result).toEqual({
      kind: "found",
      session: {
        sessionId: "4a0f05d1-b4ce-4226-b29b-3f46e53a08af",
        lastActivityAt: null,
      },
    });
  });
});
