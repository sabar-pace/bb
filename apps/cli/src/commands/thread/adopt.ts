import { realpath } from "node:fs/promises";
import { relative, resolve, isAbsolute } from "node:path";
import { Command } from "commander";
import { fetchLocalHostId } from "@bb/sdk/node";
import { action, CliUsageError } from "../../action.js";
import { createCliBbSdk } from "../../client.js";
import { outputJson } from "../../command-result.js";
import { findLocalProviderSession } from "../../provider-sessions.js";
import {
  readLocalProviderHistory,
  type LocalProviderHistory,
} from "../../provider-history.js";
import { resolveMachineHostId } from "../machine.js";

const RECENT_ACTIVITY_MS = 2 * 60 * 1000;

interface ThreadAdoptCommandOptions {
  provider: string;
  session?: string;
  latest?: boolean;
  path?: string;
  machine?: string;
  project?: string;
  title?: string;
  model?: string;
  check?: boolean;
  history?: boolean;
  replace?: boolean;
  json?: boolean;
}

function isSameOrInside(folder: string, root: string): boolean {
  const rel = relative(root, folder);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function localFolder(path: string): Promise<string> {
  try {
    return await realpath(resolve(path));
  } catch {
    throw new CliUsageError({
      code: "invalid_value",
      hint: null,
      message: `Folder ${path} does not exist on this machine.`,
    });
  }
}

async function resolveProjectId(args: {
  serverUrl: string;
  hostId: string;
  folder: string;
}): Promise<string> {
  const projects = await createCliBbSdk(args.serverUrl).projects.list();
  let best: { id: string; rootLength: number } | null = null;
  for (const project of projects) {
    for (const source of project.sources) {
      if (source.type !== "local_path" || source.hostId !== args.hostId)
        continue;
      const root = resolve(source.path);
      if (!isSameOrInside(args.folder, root)) continue;
      if (best === null || root.length > best.rootLength) {
        best = { id: project.id, rootLength: root.length };
      }
    }
  }
  if (best === null) {
    throw new CliUsageError({
      code: "adopt_no_project",
      message: `No bb project holds ${args.folder} on that machine.`,
      hint: "Create one with `bb project create --name <name> --root <folder>`, or pass --project <id>.",
    });
  }
  return best.id;
}

function minutesAgo(at: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 10) return "a few seconds ago";
  return seconds < 90
    ? `${seconds} seconds ago`
    : `${Math.round(seconds / 60)} minutes ago`;
}

export function registerAdoptCommand(
  parent: Command,
  getUrl: () => string,
): void {
  parent
    .command("adopt")
    .description(
      "Adopt an agent session started outside bb (claude, codex or grok in a terminal): create an idle thread in its folder whose next message resumes it",
    )
    .requiredOption(
      "--provider <id>",
      "Provider of the session: claude-code, codex or acp-grok",
    )
    .option("--session <id>", "The provider's session id")
    .option(
      "--latest",
      "Adopt the most recent session of that provider in the folder",
    )
    .option("--path <dir>", "Folder the session ran in (default: this folder)")
    .option(
      "--machine <id-or-name>",
      "Machine the session ran on (default: this machine)",
    )
    .option(
      "--project <id>",
      "Project for the thread (default: the project whose source holds the folder)",
    )
    .option("--title <title>", "Thread title")
    .option(
      "--model <model>",
      "Model for the next turns (default: the provider's default model)",
    )
    .option("--no-check", "Skip looking the session up on this machine first")
    .option("--no-history", "Don't import the session's earlier messages")
    .option(
      "--replace",
      "If a bb thread already owns the session, take it over and archive that thread",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: ThreadAdoptCommandOptions) => {
        if ((opts.session === undefined) === (opts.latest !== true)) {
          throw new CliUsageError({
            code: "missing_required",
            hint: "Find the id with `claude --resume`, `codex resume` or `grok sessions list` in the session's folder.",
            message: "Pass either --session <id> or --latest.",
          });
        }
        const serverUrl = getUrl();
        const localHostId = await fetchLocalHostId();
        if (!localHostId) {
          throw new CliUsageError({
            code: "adopt_no_local_machine",
            message: "Cannot reach this machine's bb daemon.",
            hint: "Start bb on this machine first: adopt checks whether the session is here.",
          });
        }
        const hostId =
          opts.machine === undefined
            ? localHostId
            : await resolveMachineHostId({
                serverUrl,
                target: opts.machine,
                requireConnected: true,
              });
        const isLocal = hostId === localHostId;
        const folder = isLocal
          ? await localFolder(opts.path ?? process.cwd())
          : resolve(opts.path ?? process.cwd());

        const warnings: string[] = [];
        let sessionId = opts.session ?? null;
        if (opts.latest === true && !isLocal) {
          throw new CliUsageError({
            code: "invalid_value",
            message: "--latest only looks on this machine.",
            hint: "Pass --session <id> for a session on another machine.",
          });
        }
        if (isLocal && (opts.check !== false || opts.latest === true)) {
          const lookup = await findLocalProviderSession({
            providerId: opts.provider,
            folder,
            sessionId,
          });
          if (lookup.kind === "missing") {
            throw new CliUsageError({
              code: "adopt_session_not_found",
              hint:
                opts.latest === true || lookup.otherFolder === true
                  ? null
                  : "Pass --no-check to adopt it anyway.",
              message: lookup.detail,
            });
          }
          if (lookup.kind === "found") {
            sessionId = lookup.session.sessionId;
            const at = lookup.session.lastActivityAt;
            if (at !== null && Date.now() - at < RECENT_ACTIVITY_MS) {
              warnings.push(
                `The session was written ${minutesAgo(at)}. Close the program running it before you send a message in bb: two programs writing one session corrupt it.`,
              );
            }
          }
        }
        if (sessionId === null) {
          throw new CliUsageError({
            code: "adopt_session_not_found",
            hint: null,
            message: `Can't find sessions for ${opts.provider} on this machine; pass --session <id>.`,
          });
        }

        const projectId =
          opts.project ??
          (await resolveProjectId({ serverUrl, hostId, folder }));
        let history: LocalProviderHistory = { turns: [], omittedTurns: 0 };
        if (opts.history !== false) {
          if (isLocal) {
            try {
              history = await readLocalProviderHistory({
                providerId: opts.provider,
                folder,
                sessionId,
              });
            } catch (error) {
              const message =
                error instanceof Error ? error.message : String(error);
              warnings.push(
                `Could not import the session's earlier messages: ${message}`,
              );
            }
          } else {
            warnings.push(
              "Earlier messages were not imported: run the adopt on the machine the session is on to import them.",
            );
          }
        }
        if (history.omittedTurns > 0) {
          warnings.push(
            `The session is very long, so its oldest ${history.omittedTurns} turns were not imported.`,
          );
        }
        const thread = await createCliBbSdk(serverUrl).threads.adopt({
          projectId,
          hostId,
          path: folder,
          providerId: opts.provider,
          sessionId,
          ...(opts.title === undefined ? {} : { title: opts.title }),
          ...(opts.model === undefined ? {} : { model: opts.model }),
          ...(history.turns.length === 0 ? {} : { history: history.turns }),
          ...(opts.replace === true ? { replace: true } : {}),
        });
        if (
          outputJson(opts, {
            ok: true as const,
            threadId: thread.id,
            sessionId,
            path: folder,
            importedTurns: history.turns.length,
            warnings,
          })
        ) {
          return;
        }
        console.log(
          `Adopted ${opts.provider} session ${sessionId} as thread ${thread.id} in ${folder}.`,
        );
        if (history.turns.length > 0) {
          console.log(`Imported ${history.turns.length} earlier turns.`);
        }
        console.log(`Continue it with: bb tui ${thread.id}`);
        for (const warning of warnings) console.error(`Warning: ${warning}`);
      }),
    );
}
