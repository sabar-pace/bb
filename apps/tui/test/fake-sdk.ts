import type { PendingInteraction } from "@bb/domain";
import { vi } from "vitest";
import {
  ThreadSession,
  type FolderContext,
  type TuiSdk,
} from "../src/session.js";

type Callback = (event: never) => void;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export function threadResponse(
  id: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    id,
    projectId: "proj_1",
    environmentId: "env_1",
    providerId: "claude-code",
    title: `Title ${id}`,
    titleFallback: null,
    status: "idle",
    canEditMessages: true,
    failedTurn: null,
    queuedMessageCount: 0,
    ...overrides,
  };
}

export function userRow(index: number) {
  return {
    id: `row_${index}`,
    kind: "conversation",
    role: "user",
    initiator: "user",
    text: `message ${index}`,
    createdAt: 1_000 + index,
  };
}

export function createFakeSdk() {
  const subscriptions: {
    event: string;
    threadId?: string;
    callback: Callback;
  }[] = [];
  let timelineRows = 1;
  let timelineExtras: Record<string, unknown> = {};
  let threadExtras: Record<string, unknown> = {};
  let interactions: PendingInteraction[] = [];
  const holds: Deferred<void>[] = [];
  let holdReads = false;
  let threadStatus = "idle";

  const threads = {
    get: vi.fn(async ({ threadId }: { threadId: string }) =>
      threadResponse(threadId, { status: threadStatus, ...threadExtras }),
    ),
    timeline: vi.fn(async () => {
      if (holdReads) {
        const hold = deferred<void>();
        holds.push(hold);
        await hold.promise;
      }
      return {
        rows: Array.from({ length: timelineRows }, (_, index) =>
          userRow(index),
        ),
        pendingSteers: [],
        timelinePage: { olderCursor: null },
        contextWindowUsage: {
          usedTokens: 12_000,
          modelContextWindow: 200_000,
          estimated: false,
        },
        activePromptMode: null,
        activeThinking: null,
        activeWorkflows: [],
        activeBackgroundCommands: [],
        pendingTodos: null,
        providerCommands: null,
        modelFallback: null,
        ...timelineExtras,
      };
    }),
    send: vi.fn(async () => ({ delivery: "sent" })),
    spawn: vi.fn(async () => threadResponse("thr_new")),
    stop: vi.fn(async () => ({})),
    compact: vi.fn(async () => ({})),
    clearContext: vi.fn(async () => ({})),
    cancelPlan: vi.fn(async () => ({})),
    retry: vi.fn(async () => ({})),
    editMessage: vi.fn(async () => ({})),
    move: vi.fn(async () => ({
      toPath: "/home/ubuntu/x",
      fileCount: 3,
      sessionMoved: true,
    })),
    list: vi.fn(async () => []),
    defaultExecutionOptions: vi.fn(async () => ({
      model: "opus",
      reasoningLevel: "high",
      permissionMode: "accept-edits",
    })),
    interactions: {
      list: vi.fn(async () => interactions),
      resolve: vi.fn(async () => ({})),
    },
    queuedMessages: {
      list: vi.fn(async () => [
        {
          id: "queued_1",
          content: [
            { type: "text", text: "after that, run the tests", mentions: [] },
          ],
        },
      ]),
      send: vi.fn(async () => ({})),
      delete: vi.fn(async () => ({})),
    },
    experimental_backgroundTasks: {
      stop: vi.fn(async () => ({})),
    },
  };
  const projects = {
    commands: vi.fn(async () => ({
      commands: [
        {
          name: "review",
          source: "skill",
          origin: "project",
          description: "Review the diff",
          argumentHint: null,
          submitOnSelect: true,
        },
      ],
    })),
    paths: vi.fn(async () => ({
      paths: [
        {
          kind: "file",
          path: "src/index.ts",
          name: "index.ts",
          score: 1,
          positions: [],
          folderPath: "src",
        },
        {
          kind: "directory",
          path: "src/lib",
          name: "lib",
          score: 1,
          positions: [],
          folderPath: "src",
        },
      ],
      truncated: false,
    })),
    defaultExecutionOptions: vi.fn(async () => ({
      providerId: "claude-code",
      model: "opus",
      serviceTier: null,
      reasoningLevel: "medium",
      permissionMode: "auto",
    })),
    newThreadExecution: vi.fn(async () => ({
      providerId: "claude-code",
      model: "opus",
    })),
  };
  const providers = {
    models: vi.fn(async () => ({
      providers: [],
      permissionCeiling: "full",
      selectedOnlyModels: [],
      modelLoadError: null,
      models: [
        {
          id: "claude-code:opus",
          model: "opus",
          displayName: "Opus",
          description: "Most capable",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "Fast" },
            { reasoningEffort: "high", description: "Thorough" },
          ],
          defaultReasoningEffort: "high",
          isDefault: true,
        },
        {
          id: "claude-code:haiku",
          model: "haiku",
          displayName: "Haiku",
          description: "Fastest",
          supportedReasoningEfforts: [],
          defaultReasoningEffort: "medium",
          isDefault: false,
        },
      ],
    })),
  };
  const sdk = {
    threads,
    projects,
    providers,
    environments: { get: vi.fn(async () => ({ hostId: "host_box" })) },
    hosts: {
      list: vi.fn(async () => [{ id: "host_box", name: "sabar-dev-box" }]),
    },
    subscribe: vi.fn(
      (args: { event: string; threadId?: string; callback: Callback }) => {
        subscriptions.push(args);
        return () => {
          const index = subscriptions.indexOf(args);
          if (index !== -1) subscriptions.splice(index, 1);
        };
      },
    ),
  };
  return {
    sdk: sdk as unknown as TuiSdk,
    threads,
    projects,
    providers,
    subscriptions,
    emit(event: string, payload: unknown = {}) {
      for (const subscription of [...subscriptions]) {
        if (subscription.event === event)
          subscription.callback(payload as never);
      }
    },
    setTimelineRows(count: number) {
      timelineRows = count;
    },
    setTimelineExtras(extras: Record<string, unknown>) {
      timelineExtras = extras;
    },
    setThreadExtras(extras: Record<string, unknown>) {
      threadExtras = extras;
    },
    setInteractions(next: PendingInteraction[]) {
      interactions = next;
    },
    setThreadStatus(status: string) {
      threadStatus = status;
    },
    holdReads(on: boolean) {
      holdReads = on;
    },
    releaseReads() {
      for (const hold of holds.splice(0)) hold.resolve();
    },
  };
}

export const folder: FolderContext = {
  folder: "/dev/project",
  hostId: "host_laptop",
  projectId: "proj_1",
  providerId: null,
  model: null,
};

export function createSession(
  fake: ReturnType<typeof createFakeSdk>,
  overrides: Partial<FolderContext> = {},
) {
  return new ThreadSession({
    sdk: fake.sdk,
    folder: { ...folder, ...overrides },
    resolveMachineHostId: async (target) => {
      if (target === "nowhere") throw new Error("No machine named nowhere");
      return "host_box";
    },
    color: false,
    refreshGapMs: 0,
    formatTimeline: (rows) => `rows:${rows.length}`,
  });
}

export function printedTexts(session: ThreadSession): string[] {
  return session.getState().printed.map((item) => item.text);
}
