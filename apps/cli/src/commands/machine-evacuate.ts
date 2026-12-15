import type { Command } from "commander";
import { BbHttpError } from "@bb/sdk";
import { action } from "../action.js";
import { createCliBbSdk } from "../client.js";
import { outputJson, reportCommandResult } from "../command-result.js";
import { resolveMachineHostId } from "./machine.js";

const THREAD_PAGE_SIZE = 200;

export interface PathMapping {
  from: string;
  to: string;
}

export interface EvacuationThread {
  threadId: string;
  title: string | null;
  environmentId: string | null;
  path: string | null;
}

export interface EvacuationStep {
  threadId: string;
  title: string | null;
  fromPath: string;
  toPath: string;
  /** Sync into an existing folder: asked for, or a folder an earlier step of this run fills. */
  replace: boolean;
}

export interface EvacuationSkip {
  threadId: string;
  title: string | null;
  reason: string;
}

export interface EvacuationPlan {
  steps: EvacuationStep[];
  skipped: EvacuationSkip[];
}

function trimTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/u, "") : path;
}

/** Parses `--path-map OLD=NEW`; both sides must be absolute folders. */
export function parsePathMapping(value: string): PathMapping {
  const separator = value.indexOf("=");
  const from = separator < 0 ? "" : trimTrailingSlash(value.slice(0, separator));
  const to = separator < 0 ? "" : trimTrailingSlash(value.slice(separator + 1));
  if (!from.startsWith("/") || !to.startsWith("/")) {
    throw new Error(
      `--path-map takes OLD=NEW with absolute folders, such as /Users/me/dev=/home/me/dev; got '${value}'.`,
    );
  }
  return { from, to };
}

/**
 * Rewrites `path` with the mapping whose `from` is its longest leading folder;
 * a path no mapping covers stays the same.
 */
export function mapPath(path: string, mappings: readonly PathMapping[]): string {
  let best: PathMapping | null = null;
  for (const mapping of mappings) {
    const covers =
      path === mapping.from ||
      path.startsWith(mapping.from === "/" ? "/" : `${mapping.from}/`);
    if (covers && (best === null || mapping.from.length > best.from.length)) {
      best = mapping;
    }
  }
  if (best === null) return path;
  const rest = path.slice(best.from.length).replace(/^\/+/u, "");
  if (rest.length === 0) return best.to;
  return best.to === "/" ? `/${rest}` : `${best.to}/${rest}`;
}

/**
 * One move per thread. Threads sharing a folder share it on the target too:
 * the first move fills the folder, and the later ones sync into it.
 */
export function planEvacuation(
  threads: readonly EvacuationThread[],
  options: { mappings: readonly PathMapping[]; replace: boolean },
): EvacuationPlan {
  const steps: EvacuationStep[] = [];
  const skipped: EvacuationSkip[] = [];
  const filled = new Set<string>();
  for (const thread of threads) {
    if (thread.environmentId === null || thread.path === null) {
      skipped.push({
        threadId: thread.threadId,
        title: thread.title,
        reason: "It has no folder on the machine.",
      });
      continue;
    }
    const toPath = mapPath(thread.path, options.mappings);
    steps.push({
      threadId: thread.threadId,
      title: thread.title,
      fromPath: thread.path,
      toPath,
      replace: options.replace || filled.has(toPath),
    });
    filled.add(toPath);
  }
  return { steps, skipped };
}

interface MachineEvacuateCommandOptions {
  to: string;
  pathMap?: PathMapping[];
  replace?: boolean;
  stop?: boolean;
  dryRun?: boolean;
  json?: boolean;
}

export interface EvacuationMoved extends EvacuationStep {
  fileCount: number;
  sizeBytes: number;
  sessionMoved: boolean;
}

export interface EvacuationFailed extends EvacuationStep {
  code: string | null;
  message: string;
}

/**
 * Moves the planned threads one at a time; one failure does not stop the rest.
 * A thread syncs into a shared folder only once an earlier move of this run
 * filled it: if that move failed, the folder may hold something else.
 */
export async function runEvacuation(
  steps: readonly EvacuationStep[],
  options: {
    replace: boolean;
    move: (
      step: EvacuationStep,
    ) => Promise<{ fileCount: number; sizeBytes: number; sessionMoved: boolean }>;
    onMoved?: (step: EvacuationMoved) => void;
    onFailed?: (step: EvacuationFailed) => void;
  },
): Promise<{ moved: EvacuationMoved[]; failed: EvacuationFailed[] }> {
  const moved: EvacuationMoved[] = [];
  const failed: EvacuationFailed[] = [];
  const filled = new Set<string>();
  for (const planned of steps) {
    const step = {
      ...planned,
      replace: options.replace || filled.has(planned.toPath),
    };
    try {
      const result = await options.move(step);
      filled.add(step.toPath);
      const done = {
        ...step,
        fileCount: result.fileCount,
        sizeBytes: result.sizeBytes,
        sessionMoved: result.sessionMoved,
      };
      moved.push(done);
      options.onMoved?.(done);
    } catch (err: unknown) {
      const refused = {
        ...step,
        code: err instanceof BbHttpError ? err.code : null,
        message: err instanceof Error ? err.message : String(err),
      };
      failed.push(refused);
      options.onFailed?.(refused);
    }
  }
  return { moved, failed };
}

function label(thread: { threadId: string; title: string | null }): string {
  return thread.title === null
    ? thread.threadId
    : `${thread.threadId} (${thread.title})`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function listMachineThreads(
  serverUrl: string,
  hostId: string,
): Promise<EvacuationThread[]> {
  const sdk = createCliBbSdk(serverUrl);
  const rows = [];
  for (let offset = 0; ; offset += THREAD_PAGE_SIZE) {
    const page = await sdk.threads.list({
      hostId,
      archived: false,
      limit: THREAD_PAGE_SIZE,
      offset,
    });
    rows.push(...page);
    if (page.length < THREAD_PAGE_SIZE) break;
  }
  const paths = new Map<string, string | null>();
  for (const environmentId of new Set(
    rows.flatMap((row) => (row.environmentId === null ? [] : [row.environmentId])),
  )) {
    const environment = await sdk.environments.get({ environmentId });
    paths.set(environmentId, environment.path);
  }
  return rows.map((row) => ({
    threadId: row.id,
    title: row.title,
    environmentId: row.environmentId,
    path: row.environmentId === null ? null : (paths.get(row.environmentId) ?? null),
  }));
}

export function registerMachineEvacuateCommand(
  machine: Command,
  getUrl: () => string,
): void {
  machine
    .command("evacuate <from>")
    .description(
      "Move every thread on a machine to another one, such as before closing a laptop: each thread's working tree, git history and Claude Code session go with it",
    )
    .requiredOption("--to <id-or-name>", "The machine to move the threads to")
    .option(
      "--path-map <old=new>",
      "Rewrite folders that start with OLD to start with NEW on the target, such as /Users/me/dev=/home/me/dev (repeatable; default: same folders)",
      (value: string, previous: PathMapping[] = []) => [
        ...previous,
        parsePathMapping(value),
      ],
    )
    .option(
      "--replace",
      "Sync into folders that already exist on the target, keeping their ignored files such as node_modules",
    )
    .option("--stop", "Stop running turns first instead of skipping those threads")
    .option("--dry-run", "Show what would move without moving anything")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (from: string, opts: MachineEvacuateCommandOptions) => {
        const serverUrl = getUrl();
        const fromHostId = await resolveMachineHostId({
          serverUrl,
          target: from,
          requireConnected: true,
        });
        const toHostId = await resolveMachineHostId({
          serverUrl,
          target: opts.to,
          requireConnected: true,
        });
        if (fromHostId === toHostId) {
          throw new Error("The source and target are the same machine.");
        }
        const plan = planEvacuation(
          await listMachineThreads(serverUrl, fromHostId),
          { mappings: opts.pathMap ?? [], replace: opts.replace === true },
        );

        if (opts.dryRun === true) {
          if (outputJson(opts, { ok: true, dryRun: true, fromHostId, toHostId, ...plan }))
            return;
          if (plan.steps.length === 0) console.log("No threads to move.");
          for (const step of plan.steps) {
            console.log(
              `${label(step)}: ${step.fromPath} → ${opts.to.trim()}:${step.toPath}${step.replace ? " (sync)" : ""}`,
            );
          }
          for (const skip of plan.skipped) {
            console.log(`${label(skip)}: skipped. ${skip.reason}`);
          }
          return;
        }

        const sdk = createCliBbSdk(serverUrl);
        const { moved, failed } = await runEvacuation(plan.steps, {
          replace: opts.replace === true,
          move: (step) =>
            sdk.threads.move({
              threadId: step.threadId,
              hostId: toHostId,
              path: step.toPath,
              replace: step.replace,
              stop: opts.stop === true,
            }),
          onMoved: (step) => {
            if (opts.json === true) return;
            console.log(
              `Moved ${label(step)} to ${opts.to.trim()}:${step.toPath} (${step.fileCount} files, ${formatBytes(step.sizeBytes)}${step.sessionMoved ? ", session" : ""}).`,
            );
          },
          onFailed: (step) => {
            if (opts.json === true) return;
            console.log(`Did not move ${label(step)}: ${step.message}`);
          },
        });

        const summary = {
          ok: failed.length === 0,
          fromHostId,
          toHostId,
          moved,
          failed,
          skipped: plan.skipped,
        };
        const lines = plan.skipped.map(
          (skip) => `Skipped ${label(skip)}: ${skip.reason}`,
        );
        lines.push(
          plan.steps.length === 0
            ? "No threads to move."
            : `${moved.length} of ${plan.steps.length} thread(s) moved.`,
        );
        reportCommandResult(opts, summary, {
          text: lines,
          failure:
            failed.length === 0
              ? null
              : {
                  message: `${failed.length} thread(s) did not move.`,
                  code: "machine_evacuate_incomplete",
                  hint: "A busy thread moves with --stop; a folder that already has files, with --replace.",
                },
        });
      }),
    );
}
