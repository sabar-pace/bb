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
    ...overrides,
  };
}

function timelineResponse(rowCount: number) {
  return {
    rows: Array.from({ length: rowCount }, (_, index) => ({
      id: `row_${index}`,
    })),
    pendingSteers: [],
    timelinePage: { olderCursor: null },
    contextWindowUsage: {
      usedTokens: 12_000,
      modelContextWindow: 200_000,
      estimated: false,
    },
  };
}

export function createFakeSdk() {
  const subscriptions: {
    event: string;
    threadId?: string;
    callback: Callback;
  }[] = [];
  let timelineRows = 1;
  let interactions: PendingInteraction[] = [];
  const holds: Deferred<void>[] = [];
  let holdReads = false;
  let threadStatus = "idle";

  const threads = {
    get: vi.fn(async ({ threadId }: { threadId: string }) =>
      threadResponse(threadId, { status: threadStatus }),
    ),
    timeline: vi.fn(async () => {
      if (holdReads) {
        const hold = deferred<void>();
        holds.push(hold);
        await hold.promise;
      }
      return timelineResponse(timelineRows);
    }),
    send: vi.fn(async () => ({ delivery: "sent" })),
    spawn: vi.fn(async () => threadResponse("thr_new")),
    stop: vi.fn(async () => ({})),
    compact: vi.fn(async () => ({})),
    move: vi.fn(async () => ({
      toPath: "/home/ubuntu/x",
      fileCount: 3,
      sessionMoved: true,
    })),
    list: vi.fn(async () => []),
    defaultExecutionOptions: vi.fn(async () => ({ model: "opus" })),
    interactions: {
      list: vi.fn(async () => interactions),
      resolve: vi.fn(async () => ({})),
    },
  };
  const sdk = {
    threads,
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
