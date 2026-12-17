import type {
  PendingInteraction,
  PendingInteractionResolution,
  ThreadListEntry,
} from "@bb/domain";
import type { BbRealtimeConnectionState, BbSdk } from "@bb/sdk";
import type { ThreadResponse } from "@bb/server-contract";
import { formatThreadTimelineText } from "@bb/thread-view";
import { threadsInFolder } from "./folder-target.js";
import { renderMarkdown } from "./markdown.js";

export interface TuiSdk {
  readonly threads: Pick<
    BbSdk["threads"],
    | "compact"
    | "defaultExecutionOptions"
    | "get"
    | "list"
    | "move"
    | "send"
    | "spawn"
    | "stop"
    | "timeline"
  > & {
    readonly interactions: Pick<
      BbSdk["threads"]["interactions"],
      "list" | "resolve"
    >;
  };
  readonly environments: Pick<BbSdk["environments"], "get">;
  readonly hosts: Pick<BbSdk["hosts"], "list">;
  readonly subscribe: BbSdk["subscribe"];
}

export interface FolderContext {
  readonly folder: string;
  readonly hostId: string;
  readonly projectId: string | null;
  readonly providerId: string | null;
  readonly model: string | null;
}

export interface SessionNotice {
  readonly kind: "info" | "error";
  readonly text: string;
}

export interface SessionState {
  readonly threadId: string | null;
  readonly thread: ThreadResponse | null;
  readonly transcript: string;
  readonly olderHistoryOmitted: boolean;
  readonly interactions: readonly PendingInteraction[];
  readonly model: string | null;
  readonly machineName: string | null;
  readonly contextUsage: {
    readonly used: number;
    readonly window: number;
  } | null;
  readonly connection: BbRealtimeConnectionState;
  readonly busy: string | null;
  readonly notice: SessionNotice | null;
}

export interface SessionOptions {
  readonly sdk: TuiSdk;
  readonly folder: FolderContext;
  readonly resolveMachineHostId: (target: string) => Promise<string>;
  readonly color: boolean;
  readonly segmentLimit?: number;
  readonly refreshGapMs?: number;
  readonly formatTimeline?: (
    rows: Parameters<typeof formatThreadTimelineText>[0],
    color: boolean,
  ) => string;
}

const DEFAULT_SEGMENT_LIMIT = 20;

function defaultFormatTimeline(
  rows: Parameters<typeof formatThreadTimelineText>[0],
  color: boolean,
): string {
  return formatThreadTimelineText(rows, {
    verbose: false,
    color,
    renderConversationText: (text, role) =>
      role === "assistant" ? renderMarkdown(text, { color }) : text,
  });
}
const DEFAULT_REFRESH_GAP_MS = 100;
const FOLDER_THREAD_PAGE = 100;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const INITIAL_STATE: SessionState = {
  threadId: null,
  thread: null,
  transcript: "",
  olderHistoryOmitted: false,
  interactions: [],
  model: null,
  machineName: null,
  contextUsage: null,
  connection: "connecting",
  busy: null,
  notice: null,
};

export class ThreadSession {
  private state: SessionState = INITIAL_STATE;
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribeConnection: () => void;
  private unsubscribeThread: (() => void) | null = null;

  private generation = 0;
  private refreshing: Promise<void> | null = null;
  private refreshQueued = false;
  private gapTimer: ReturnType<typeof setTimeout> | null = null;
  private hostNames = new Map<string, string>();
  private environmentHost: { environmentId: string; hostId: string } | null =
    null;
  private disposed = false;

  constructor(private readonly options: SessionOptions) {
    this.unsubscribeConnection = options.sdk.subscribe({
      event: "realtime:connection",
      callback: (event) => {
        this.update({ connection: event.state });

        if (event.state === "connected" && event.reconnected) {
          this.scheduleRefresh();
        }
      },
    });
  }

  getState = (): SessionState => this.state;

  onChange = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get folder(): FolderContext {
    return this.options.folder;
  }

  private update(patch: Partial<SessionState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  setNotice(notice: SessionNotice | null): void {
    this.update({ notice });
  }

  async open(threadId: string): Promise<void> {
    this.switchTo(threadId);
    await this.refreshNow();
    void this.loadModel(threadId);
  }

  startNew(): void {
    this.switchTo(null);
  }

  private switchTo(threadId: string | null): void {
    this.generation += 1;
    this.unsubscribeThread?.();
    this.unsubscribeThread = null;
    this.refreshQueued = false;
    this.environmentHost = null;
    this.update({
      ...INITIAL_STATE,
      connection: this.state.connection,
      threadId,
      model: threadId === null ? this.options.folder.model : null,
    });
    if (threadId === null) return;
    this.unsubscribeThread = this.options.sdk.subscribe({
      event: "thread:changed",
      threadId,
      callback: () => this.scheduleRefresh(),
    });
  }

  scheduleRefresh(): void {
    if (this.state.threadId === null || this.disposed) return;
    if (this.refreshing !== null || this.gapTimer !== null) {
      this.refreshQueued = true;
      return;
    }
    void this.refreshNow();
  }

  async refreshNow(): Promise<void> {
    if (this.refreshing !== null) {
      this.refreshQueued = true;
      return this.refreshing;
    }
    const run = this.readThread().finally(() => {
      this.refreshing = null;
      if (!this.refreshQueued || this.disposed) return;
      this.refreshQueued = false;
      this.gapTimer = setTimeout(() => {
        this.gapTimer = null;
        void this.refreshNow();
      }, this.options.refreshGapMs ?? DEFAULT_REFRESH_GAP_MS);
    });
    this.refreshing = run;
    return run;
  }

  private async readThread(): Promise<void> {
    const threadId = this.state.threadId;
    if (threadId === null) return;
    const generation = this.generation;
    const { sdk } = this.options;
    try {
      const [thread, timeline, interactions] = await Promise.all([
        sdk.threads.get({ threadId }),
        sdk.threads.timeline({
          threadId,
          segmentLimit: this.options.segmentLimit ?? DEFAULT_SEGMENT_LIMIT,
        }),
        sdk.threads.interactions.list({ threadId }),
      ]);
      if (generation !== this.generation) return;
      const machineName = await this.machineNameFor(thread.environmentId);
      if (generation !== this.generation) return;
      const usage = timeline.contextWindowUsage;
      this.update({
        thread,
        transcript: (this.options.formatTimeline ?? defaultFormatTimeline)(
          [...timeline.rows, ...timeline.pendingSteers],
          this.options.color,
        ),
        olderHistoryOmitted: timeline.timelinePage.olderCursor !== null,
        interactions: interactions.filter(
          (interaction) => interaction.status === "pending",
        ),
        machineName,
        contextUsage:
          usage === undefined
            ? null
            : { used: usage.usedTokens, window: usage.modelContextWindow },
      });
    } catch (error: unknown) {
      if (generation !== this.generation) return;
      this.update({
        notice: {
          kind: "error",
          text: `Could not read the thread: ${errorMessage(error)}`,
        },
      });
    }
  }

  private async machineNameFor(
    environmentId: string | null,
  ): Promise<string | null> {
    if (environmentId === null) return null;
    const { sdk } = this.options;
    if (this.environmentHost?.environmentId !== environmentId) {
      const environment = await sdk.environments.get({ environmentId });
      this.environmentHost = { environmentId, hostId: environment.hostId };
    }
    const { hostId } = this.environmentHost;
    if (!this.hostNames.has(hostId)) {
      const hosts = await sdk.hosts.list();
      this.hostNames = new Map(hosts.map((host) => [host.id, host.name]));
    }
    return this.hostNames.get(hostId) ?? hostId;
  }

  private async loadModel(threadId: string): Promise<void> {
    const generation = this.generation;
    try {
      const options = await this.options.sdk.threads.defaultExecutionOptions({
        threadId,
      });
      if (generation === this.generation) {
        this.update({ model: options?.model ?? null });
      }
    } catch {}
  }

  private async act<T>(
    label: string,
    work: () => Promise<T>,
  ): Promise<T | undefined> {
    this.update({ busy: label, notice: null });
    try {
      return await work();
    } catch (error: unknown) {
      this.update({ notice: { kind: "error", text: errorMessage(error) } });
      return undefined;
    } finally {
      this.update({ busy: null });
    }
  }

  async submitPrompt(text: string): Promise<void> {
    const input = [{ type: "text" as const, text, mentions: [] }];
    const threadId = this.state.threadId;
    const { sdk, folder } = this.options;
    if (threadId !== null) {
      await this.act("Sending…", async () => {
        await sdk.threads.send({ threadId, input, mode: "steer-if-active" });
        await this.refreshNow();
      });
      return;
    }
    const projectId = folder.projectId;
    if (projectId === null) {
      this.update({
        notice: {
          kind: "error",
          text: `${folder.folder} is in no bb project on this machine. Add it with \`bb project create\` or \`bb project source add\`, or open a thread with /open <id>.`,
        },
      });
      return;
    }
    const created = await this.act("Starting thread…", () =>
      sdk.threads.spawn({
        origin: "cli",
        projectId,
        ...(folder.providerId === null
          ? {}
          : { providerId: folder.providerId }),
        ...(folder.model === null ? {} : { model: folder.model }),
        input,
        environment: {
          type: "host",
          hostId: folder.hostId,
          workspace: { type: "unmanaged", path: folder.folder },
        },
      }),
    );
    if (created !== undefined) await this.open(created.id);
  }

  async stop(): Promise<void> {
    const threadId = this.state.threadId;
    if (threadId === null) return;
    await this.act("Stopping…", async () => {
      await this.options.sdk.threads.stop({ threadId });
      await this.refreshNow();
    });
  }

  async compact(): Promise<void> {
    const threadId = this.requireThread("/compact");
    if (threadId === null) return;
    await this.act("Compacting…", async () => {
      await this.options.sdk.threads.compact({ threadId });
      await this.refreshNow();
    });
  }

  async move(machine: string, path: string | null): Promise<void> {
    const threadId = this.requireThread("/move");
    if (threadId === null) return;
    const result = await this.act(`Moving to ${machine}…`, async () => {
      const hostId = await this.options.resolveMachineHostId(machine);
      return this.options.sdk.threads.move({
        threadId,
        hostId,
        ...(path === null ? {} : { path }),
      });
    });
    if (result === undefined) return;
    this.environmentHost = null;
    await this.refreshNow();
    this.update({
      notice: {
        kind: "info",
        text: `Moved to ${machine}:${result.toPath} (${result.fileCount} files). ${
          result.sessionMoved
            ? "The next turn resumes the same session there."
            : "The next turn starts a new session there."
        }`,
      },
    });
  }

  async resolveInteraction(
    interactionId: string,
    resolution: PendingInteractionResolution,
  ): Promise<void> {
    const threadId = this.state.threadId;
    if (threadId === null) return;
    await this.act("Answering…", async () => {
      await this.options.sdk.threads.interactions.resolve({
        threadId,
        interactionId,
        resolution,
      });
      await this.refreshNow();
    });
  }

  async folderThreads(): Promise<ThreadListEntry[]> {
    const { sdk, folder } = this.options;
    const threads = await sdk.threads.list({
      hostId: folder.hostId,
      ...(folder.projectId === null ? {} : { projectId: folder.projectId }),
      limit: FOLDER_THREAD_PAGE,
    });
    return threadsInFolder({
      threads,
      hostId: folder.hostId,
      folder: folder.folder,
    });
  }

  private requireThread(command: string): string | null {
    if (this.state.threadId !== null) return this.state.threadId;
    this.update({
      notice: {
        kind: "error",
        text: `${command} needs a thread; send a prompt first.`,
      },
    });
    return null;
  }

  dispose(): void {
    this.disposed = true;
    this.generation += 1;
    if (this.gapTimer !== null) clearTimeout(this.gapTimer);
    this.unsubscribeThread?.();
    this.unsubscribeConnection();
    this.listeners.clear();
  }
}
