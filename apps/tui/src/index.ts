import path from "node:path";
import { createElement } from "react";
import { render } from "ink";
import { App } from "./app.js";
import { findProjectForFolder, threadsInFolder } from "./folder-target.js";
import { ThreadSession, type FolderContext, type TuiSdk } from "./session.js";

export type { TuiSdk } from "./session.js";

export type TuiTarget =
  | { readonly kind: "new" }
  | { readonly kind: "continue" }
  | { readonly kind: "thread"; readonly threadId: string };

export interface RunTuiOptions {
  readonly sdk: TuiSdk & {
    readonly projects: Pick<import("@bb/sdk").BbSdk["projects"], "list">;
  };
  readonly folder: string;
  readonly target: TuiTarget;
  readonly hostId: string;
  readonly projectId?: string;
  readonly providerId?: string;
  readonly model?: string;
  readonly resolveMachineHostId: (target: string) => Promise<string>;
  readonly stdout?: NodeJS.WriteStream;
  readonly stdin?: NodeJS.ReadStream;
}

export interface RunTuiResult {
  readonly threadId: string | null;
}

export async function resolveStart(options: RunTuiOptions): Promise<{
  folder: FolderContext;
  threadId: string | null;
}> {
  const folderPath = path.resolve(options.folder);
  let projectId = options.projectId ?? null;
  if (projectId === null) {
    const projects = await options.sdk.projects.list();
    projectId =
      findProjectForFolder({
        projects,
        hostId: options.hostId,
        folder: folderPath,
      })?.projectId ?? null;
  }
  const folder: FolderContext = {
    folder: folderPath,
    hostId: options.hostId,
    projectId,
    providerId: options.providerId ?? null,
    model: options.model ?? null,
  };
  switch (options.target.kind) {
    case "new":
      return { folder, threadId: null };
    case "thread":
      return { folder, threadId: options.target.threadId };
    case "continue": {
      const threads = await options.sdk.threads.list({
        hostId: options.hostId,
        ...(projectId === null ? {} : { projectId }),
        limit: 100,
      });
      const latest = threadsInFolder({
        threads,
        hostId: options.hostId,
        folder: folderPath,
      })[0];
      if (latest === undefined) {
        throw new Error(
          `No thread runs in ${folderPath} on this machine yet; start one with \`bb tui\`.`,
        );
      }
      return { folder, threadId: latest.id };
    }
  }
}

export function assertInteractiveTerminal(
  stdout: NodeJS.WriteStream = process.stdout,
  stdin: NodeJS.ReadStream = process.stdin,
): void {
  if (!stdout.isTTY || !stdin.isTTY) {
    throw new Error(
      "bb tui needs an interactive terminal. Use `bb thread tell` and `bb thread log` from scripts.",
    );
  }
}

export async function runTui(options: RunTuiOptions): Promise<RunTuiResult> {
  const stdout = options.stdout ?? process.stdout;
  const stdin = options.stdin ?? process.stdin;
  assertInteractiveTerminal(stdout, stdin);
  const { folder, threadId } = await resolveStart(options);
  const session = new ThreadSession({
    sdk: options.sdk,
    folder,
    resolveMachineHostId: options.resolveMachineHostId,
    color: !process.env.NO_COLOR,
  });
  if (threadId !== null) {
    await session.open(threadId);
  } else {
    session.startNew();
  }
  const instance = render(createElement(App, { session }), {
    stdout,
    stdin,
    alternateScreen: false,
    exitOnCtrlC: false,
    kittyKeyboard: { mode: "auto" },
  });
  let finalThreadId: string | null = null;
  try {
    await instance.waitUntilExit();
  } finally {
    finalThreadId = session.getState().threadId;
    session.dispose();
    instance.cleanup();
    if (finalThreadId !== null) {
      stdout.write(
        `Thread ${finalThreadId}. Reopen it with: bb tui ${finalThreadId}\n`,
      );
    }
  }
  return { threadId: finalThreadId };
}
