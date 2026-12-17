import type { Command } from "commander";
import { action, CliUsageError } from "../action.js";
import { createCliBbSdk } from "../client.js";
import { resolveLocalHostId } from "../daemon.js";
import { resolveMachineHostId } from "./machine.js";

interface TuiCommandOptions {
  continue?: boolean;
  project?: string;
  provider?: string;
  model?: string;
}

export function registerTuiCommand(
  program: Command,
  getUrl: () => string,
): void {
  program
    .command("tui [threadId]")
    .description(
      "Open a terminal UI: a new thread in this folder on this machine, the last one with -c, or any thread by id",
    )
    .option(
      "-c, --continue",
      "Continue the most recent thread that runs in this folder",
    )
    .option(
      "--project <id>",
      "Project for new threads (default: the project whose source holds this folder)",
    )
    .option("--provider <id>", "Provider for new threads")
    .option("--model <model>", "Model for new threads")
    .action(
      action(async (threadId: string | undefined, opts: TuiCommandOptions) => {
        if (threadId !== undefined && opts.continue) {
          throw new CliUsageError({
            code: "tui_conflicting_target",
            hint: "Use `bb tui <thread-id>` or `bb tui --continue`.",
            message: "Pass a thread id or --continue, not both.",
          });
        }
        const { assertInteractiveTerminal, runTui } = await import("@bb/tui");
        assertInteractiveTerminal();
        const hostId = await resolveLocalHostId();
        const serverUrl = getUrl();
        await runTui({
          sdk: createCliBbSdk(serverUrl),
          folder: process.cwd(),
          hostId,
          target:
            threadId !== undefined
              ? { kind: "thread", threadId }
              : opts.continue
                ? { kind: "continue" }
                : { kind: "new" },
          ...(opts.project === undefined ? {} : { projectId: opts.project }),
          ...(opts.provider === undefined ? {} : { providerId: opts.provider }),
          ...(opts.model === undefined ? {} : { model: opts.model }),
          resolveMachineHostId: (target) =>
            resolveMachineHostId({ serverUrl, target, requireConnected: true }),
        });
      }),
    );
}
