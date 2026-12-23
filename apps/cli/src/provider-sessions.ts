import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { execHostFile } from "@bb/process-utils";

export interface LocalProviderSession {
  sessionId: string;
  lastActivityAt: number | null;
}

export type LocalSessionLookup =
  | { kind: "found"; session: LocalProviderSession }
  | { kind: "missing"; detail: string; otherFolder?: true }
  | { kind: "unsupported" };

export interface LocalSessionEnv {
  env: NodeJS.ProcessEnv;
  homeDir: string;
  runGrok?: (args: string[], cwd: string) => Promise<string>;
}

export function defaultLocalSessionEnv(): LocalSessionEnv {
  return { env: process.env, homeDir: homedir() };
}

const CODEX_SCAN_LIMIT = 400;

export function claudeProjectDirName(folder: string): string {
  return folder.replace(/[^a-zA-Z0-9]/gu, "-");
}

function claudeProjectsDir(sessionEnv: LocalSessionEnv): string {
  return join(
    resolve(
      sessionEnv.env.CLAUDE_CONFIG_DIR || join(sessionEnv.homeDir, ".claude"),
    ),
    "projects",
  );
}

export function claudeSessionFile(
  sessionEnv: LocalSessionEnv,
  folder: string,
  sessionId: string,
): string {
  return join(
    claudeProjectsDir(sessionEnv),
    claudeProjectDirName(folder),
    `${sessionId}.jsonl`,
  );
}

function codexSessionsDirs(sessionEnv: LocalSessionEnv): string[] {
  const home = resolve(
    sessionEnv.env.CODEX_HOME || join(sessionEnv.homeDir, ".codex"),
  );
  return [join(home, "sessions"), join(home, "archived_sessions")];
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

async function mtimeOf(file: string): Promise<number | null> {
  try {
    return (await stat(file)).mtimeMs;
  } catch {
    return null;
  }
}

async function findClaudeSession(
  sessionEnv: LocalSessionEnv,
  folder: string,
  sessionId: string | null,
): Promise<LocalSessionLookup> {
  const projectsDir = claudeProjectsDir(sessionEnv);
  const projectDir = join(projectsDir, claudeProjectDirName(folder));
  if (sessionId !== null) {
    const lastActivityAt = await mtimeOf(
      join(projectDir, `${sessionId}.jsonl`),
    );
    if (lastActivityAt !== null) {
      return { kind: "found", session: { sessionId, lastActivityAt } };
    }
    for (const other of await listDir(projectsDir)) {
      if (
        (await mtimeOf(join(projectsDir, other, `${sessionId}.jsonl`))) !== null
      ) {
        return {
          kind: "missing",
          detail: `Claude Code session ${sessionId} ran in a different folder (${other}), not ${folder}. Run the adopt from the folder the session ran in.`,
          otherFolder: true,
        };
      }
    }
    return {
      kind: "missing",
      detail: `No Claude Code session ${sessionId} in ${projectDir}.`,
    };
  }
  let newest: LocalProviderSession | null = null;
  for (const name of await listDir(projectDir)) {
    if (!name.endsWith(".jsonl")) continue;
    const lastActivityAt = await mtimeOf(join(projectDir, name));
    if (lastActivityAt === null) continue;
    if (newest === null || lastActivityAt > (newest.lastActivityAt ?? 0)) {
      newest = { sessionId: name.slice(0, -".jsonl".length), lastActivityAt };
    }
  }
  return newest === null
    ? {
        kind: "missing",
        detail: `No Claude Code sessions for ${folder} in ${projectDir}.`,
      }
    : { kind: "found", session: newest };
}

async function codexRolloutFiles(
  sessionEnv: LocalSessionEnv,
): Promise<string[]> {
  const files: string[] = [];
  const [sessionsDir, archivedDir] = codexSessionsDirs(sessionEnv);
  const byNameDesc = (names: string[]) => [...names].sort().reverse();
  for (const year of byNameDesc(await listDir(sessionsDir))) {
    for (const month of byNameDesc(await listDir(join(sessionsDir, year)))) {
      for (const day of byNameDesc(
        await listDir(join(sessionsDir, year, month)),
      )) {
        const dayDir = join(sessionsDir, year, month, day);
        for (const name of byNameDesc(await listDir(dayDir))) {
          if (name.startsWith("rollout-") && name.endsWith(".jsonl")) {
            files.push(join(dayDir, name));
          }
        }
      }
    }
  }
  for (const name of byNameDesc(await listDir(archivedDir))) {
    if (name.startsWith("rollout-") && name.endsWith(".jsonl")) {
      files.push(join(archivedDir, name));
    }
  }
  return files;
}

async function readFirstLine(file: string): Promise<string | null> {
  const stream = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) return line;
    return null;
  } catch {
    return null;
  } finally {
    lines.close();
    stream.destroy();
  }
}

function codexSessionMeta(
  line: string | null,
): { id: string; cwd: string } | null {
  if (line === null) return null;
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as {
      type?: unknown;
      payload?: { id?: unknown; cwd?: unknown };
    };
    if (record.type !== "session_meta") return null;
    const { id, cwd } = record.payload ?? {};
    return typeof id === "string" && typeof cwd === "string"
      ? { id, cwd }
      : null;
  } catch {
    return null;
  }
}

async function findCodexSession(
  sessionEnv: LocalSessionEnv,
  folder: string,
  sessionId: string | null,
): Promise<LocalSessionLookup> {
  const files = await codexRolloutFiles(sessionEnv);
  if (sessionId !== null) {
    const file = files.find((candidate) =>
      candidate.endsWith(`-${sessionId}.jsonl`),
    );
    if (file === undefined) {
      return {
        kind: "missing",
        detail: `No Codex session ${sessionId} under ${codexSessionsDirs(sessionEnv)[0]}.`,
      };
    }
    const meta = codexSessionMeta(await readFirstLine(file));
    if (meta !== null && resolve(meta.cwd) !== folder) {
      return {
        kind: "missing",
        detail: `Codex session ${sessionId} ran in ${meta.cwd}, not ${folder}. Run the adopt from the folder the session ran in.`,
        otherFolder: true,
      };
    }
    return {
      kind: "found",
      session: { sessionId, lastActivityAt: await mtimeOf(file) },
    };
  }
  for (const file of files.slice(0, CODEX_SCAN_LIMIT)) {
    const meta = codexSessionMeta(await readFirstLine(file));
    if (meta !== null && resolve(meta.cwd) === folder) {
      return {
        kind: "found",
        session: { sessionId: meta.id, lastActivityAt: await mtimeOf(file) },
      };
    }
  }
  return { kind: "missing", detail: `No recent Codex sessions for ${folder}.` };
}

async function defaultRunGrok(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execHostFile("grok", args, { cwd, timeout: 30_000 });
  return String(stdout);
}

async function findGrokSession(
  sessionEnv: LocalSessionEnv,
  folder: string,
  sessionId: string | null,
): Promise<LocalSessionLookup> {
  let output: string;
  try {
    output = await (sessionEnv.runGrok ?? defaultRunGrok)(
      ["sessions", "list", "--limit", "200"],
      folder,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      kind: "missing",
      detail: `Could not list Grok Build sessions: ${message}`,
    };
  }
  const ids = output
    .split("\n")
    .map((line) => /^([0-9a-fA-F-]{36})\s/u.exec(line.trim())?.[1])
    .filter((id): id is string => id !== undefined);
  if (sessionId !== null) {
    return ids.includes(sessionId)
      ? { kind: "found", session: { sessionId, lastActivityAt: null } }
      : {
          kind: "missing",
          detail: `\`grok sessions list\` in ${folder} has no session ${sessionId}.`,
        };
  }
  const latest = ids[0];
  return latest === undefined
    ? { kind: "missing", detail: `No Grok Build sessions for ${folder}.` }
    : { kind: "found", session: { sessionId: latest, lastActivityAt: null } };
}

export async function findLocalProviderSession(args: {
  providerId: string;
  folder: string;
  sessionId: string | null;
  sessionEnv?: LocalSessionEnv;
}): Promise<LocalSessionLookup> {
  const sessionEnv = args.sessionEnv ?? defaultLocalSessionEnv();
  switch (args.providerId) {
    case "claude-code":
      return findClaudeSession(sessionEnv, args.folder, args.sessionId);
    case "codex":
      return findCodexSession(sessionEnv, args.folder, args.sessionId);
    case "acp-grok":
      return findGrokSession(sessionEnv, args.folder, args.sessionId);
    default:
      return { kind: "unsupported" };
  }
}
