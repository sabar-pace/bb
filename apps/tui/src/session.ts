import { randomUUID } from "node:crypto";
import type {
  AvailableModel,
  PendingInteraction,
  PendingInteractionResolution,
  PermissionMode,
  ReasoningLevel,
  ThreadListEntry,
  ThreadQueuedMessage,
  ThreadTimelineModelFallback,
  ThreadTimelinePendingTodos,
} from "@bb/domain";
import type { BbRealtimeConnectionState, BbSdk } from "@bb/sdk";
import type {
  ProviderCommand,
  ThreadResponse,
  TimelineRow,
  TimelineWorkflowWorkRow,
} from "@bb/server-contract";
import {
  extractThinkingStatusLine,
  formatThreadTimelineText,
} from "@bb/thread-view";
import {
  buildPromptInput,
  type AcceptedPath,
  type ComposerMode,
} from "./composer.js";
import { threadsInFolder } from "./folder-target.js";
import { renderMarkdown } from "./markdown.js";
import { lastUserMessage, planPrinting, splitSegments } from "./segments.js";

export interface TuiSdk {
  readonly threads: Pick<
    BbSdk["threads"],
    | "cancelPlan"
    | "clearContext"
    | "compact"
    | "defaultExecutionOptions"
    | "editMessage"
    | "get"
    | "list"
    | "move"
    | "retry"
    | "send"
    | "spawn"
    | "stop"
    | "timeline"
  > & {
    readonly interactions: Pick<
      BbSdk["threads"]["interactions"],
      "list" | "resolve"
    >;
    readonly queuedMessages: Pick<
      BbSdk["threads"]["queuedMessages"],
      "delete" | "list" | "send"
    >;
    readonly experimental_backgroundTasks: Pick<
      BbSdk["threads"]["experimental_backgroundTasks"],
      "stop"
    >;
  };
  readonly projects: Pick<
    BbSdk["projects"],
    "commands" | "defaultExecutionOptions" | "newThreadExecution" | "paths"
  >;
  readonly providers: Pick<BbSdk["providers"], "models">;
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

export interface PrintedItem {
  readonly key: string;
  readonly text: string;
}

export interface ExecutionSettings {
  readonly providerId: string | null;
  readonly model: string | null;
  readonly reasoningLevel: ReasoningLevel | null;
  readonly permissionMode: PermissionMode | null;
}

export interface ComposerSettings {
  readonly model: string | null;
  readonly reasoningLevel: ReasoningLevel | null;
  readonly mode: ComposerMode | null;
}

export interface SessionState {
  readonly threadId: string | null;
  readonly thread: ThreadResponse | null;
  readonly printed: readonly PrintedItem[];
  readonly liveText: string;
  readonly liveStartedAt: number | null;
  readonly interactions: readonly PendingInteraction[];
  readonly queued: readonly ThreadQueuedMessage[];
  readonly todos: ThreadTimelinePendingTodos | null;
  readonly backgroundCommands: readonly TimelineWorkflowWorkRow[];
  readonly modelFallback: ThreadTimelineModelFallback | null;
  readonly planActive: boolean;
  readonly thinking: string | null;
  readonly lastUserMessage: string | null;
  readonly execution: ExecutionSettings;
  readonly composer: ComposerSettings;
  readonly permissionCeiling: PermissionMode;
  readonly models: readonly AvailableModel[];
  readonly serverCommands: readonly ProviderCommand[];
  readonly verbose: boolean;
  readonly machineName: string | null;
  readonly contextUsage: {
    readonly used: number;
    readonly window: number;
    readonly compactionOfferAt: number | null;
  } | null;
  readonly connection: BbRealtimeConnectionState;
  readonly busy: string | null;
  readonly notice: SessionNotice | null;
}

export type TimelineFormatter = (
  rows: readonly TimelineRow[],
  options: { color: boolean; verbose: boolean },
) => string;

export interface SessionOptions {
  readonly sdk: TuiSdk;
  readonly folder: FolderContext;
  readonly resolveMachineHostId: (target: string) => Promise<string>;
  readonly color: boolean;
  readonly segmentLimit?: number;
  readonly refreshGapMs?: number;
  readonly formatTimeline?: TimelineFormatter;
}

const DEFAULT_SEGMENT_LIMIT = 20;
const DEFAULT_REFRESH_GAP_MS = 100;
const FOLDER_THREAD_PAGE = 100;
const RUNNING_STATUSES = new Set(["active", "starting", "stopping"]);

export const formatTimelineForTerminal: TimelineFormatter = (
  rows,
  { color, verbose },
) =>
  formatThreadTimelineText(rows, {
    verbose,
    color,
    layout: "bullets",
    renderConversationText: (text, role) =>
      role === "assistant" ? renderMarkdown(text, { color }) : text,
  });

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isRunning(thread: ThreadResponse | null): boolean {
  return thread !== null && RUNNING_STATUSES.has(thread.status);
}

function dim(text: string, color: boolean): string {
  return color ? `\x1b[2m${text}\x1b[22m` : text;
}

const NO_EXECUTION: ExecutionSettings = {
  providerId: null,
  model: null,
  reasoningLevel: null,
  permissionMode: null,
};

const NO_COMPOSER: ComposerSettings = {
  model: null,
  reasoningLevel: null,
  mode: null,
};

function initialState(): SessionState {
  return {
    threadId: null,
    thread: null,
    printed: [],
    liveText: "",
    liveStartedAt: null,
    interactions: [],
    queued: [],
    todos: null,
    backgroundCommands: [],
    modelFallback: null,
    planActive: false,
    thinking: null,
    lastUserMessage: null,
    execution: NO_EXECUTION,
    composer: NO_COMPOSER,
    permissionCeiling: "full",
    models: [],
    serverCommands: [],
    verbose: false,
    machineName: null,
    contextUsage: null,
    connection: "connecting",
    busy: null,
    notice: null,
  };
}

export class ThreadSession {
  private state: SessionState = initialState();
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribeConnection: () => void;
  private unsubscribeThread: (() => void) | null = null;
  private generation = 0;
  private printedKeys = new Set<string>();
  private olderNotePrinted = false;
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

  private get color(): boolean {
    return this.options.color;
  }

  private update(patch: Partial<SessionState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private print(key: string, text: string): void {
    this.update({ printed: [...this.state.printed, { key, text }] });
  }

  setNotice(notice: SessionNotice | null): void {
    this.update({ notice });
  }

  async open(threadId: string): Promise<void> {
    this.switchTo(threadId);
    await this.refreshNow();
    void this.loadComposerContext();
  }

  startNew(): void {
    this.switchTo(null);
    if (this.options.folder.projectId === null) {
      this.update({ notice: this.noProjectNotice() });
    }
    void this.loadComposerContext();
  }

  private noProjectNotice(): SessionNotice {
    const { folder } = this.options.folder;
    return {
      kind: "error",
      text: `${folder} is in no bb project on this machine, so a new thread cannot start here. Add it with \`bb project create --root ${folder} --name <name>\` (or \`bb project source add\` for an existing project) and restart bb tui, or open a thread with /open <id>.`,
    };
  }

  private switchTo(threadId: string | null): void {
    this.generation += 1;
    this.unsubscribeThread?.();
    this.unsubscribeThread = null;
    this.refreshQueued = false;
    this.environmentHost = null;
    this.printedKeys = new Set();
    this.olderNotePrinted = false;
    const fresh = initialState();
    this.update({
      ...fresh,
      printed: this.state.printed,
      connection: this.state.connection,
      verbose: this.state.verbose,
      composer: this.state.composer,
      threadId,
    });
    this.print(
      `open:${this.generation}`,
      dim(
        threadId === null
          ? `── New thread in ${this.options.folder.folder} ──`
          : `── Thread ${threadId} ──`,
        this.color,
      ),
    );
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
    const verbose = this.state.verbose;
    try {
      const [thread, timeline, interactions] = await Promise.all([
        sdk.threads.get({ threadId }),
        sdk.threads.timeline({
          threadId,
          segmentLimit: this.options.segmentLimit ?? DEFAULT_SEGMENT_LIMIT,
          ...(verbose ? { includeNestedRows: true } : {}),
        }),
        sdk.threads.interactions.list({ threadId }),
      ]);
      const queued =
        (thread.queuedMessageCount ?? 0) > 0
          ? await sdk.threads.queuedMessages.list({ threadId })
          : [];
      const machineName = await this.machineNameFor(thread.environmentId);
      if (generation !== this.generation) return;
      const pending = interactions.filter(
        (interaction) => interaction.status === "pending",
      );
      this.render({
        thread,
        rows: timeline.rows,
        pendingSteers: timeline.pendingSteers,
        olderHistory: timeline.timelinePage.olderCursor !== null,
        settled: !isRunning(thread) && pending.length === 0,
        verbose,
      });
      const usage = timeline.contextWindowUsage;
      const planActive = timeline.activePromptMode?.mode === "plan";
      const planEnded =
        this.state.planActive &&
        !planActive &&
        this.state.composer.mode?.kind === "plan";
      this.update({
        ...(planEnded
          ? { composer: { ...this.state.composer, mode: null } }
          : {}),
        thread,
        interactions: pending,
        queued,
        todos: timeline.pendingTodos,
        backgroundCommands: timeline.activeBackgroundCommands,
        modelFallback: timeline.modelFallback,
        planActive,
        thinking: extractThinkingStatusLine(timeline.activeThinking?.text),
        lastUserMessage: lastUserMessage(timeline.rows),
        machineName,
        ...(timeline.providerCommands === null
          ? {}
          : { serverCommands: timeline.providerCommands }),
        contextUsage:
          usage === undefined
            ? null
            : {
                used: usage.usedTokens,
                window: usage.modelContextWindow,
                compactionOfferAt:
                  usage.compactionOfferAt === undefined
                    ? null
                    : Date.parse(usage.compactionOfferAt),
              },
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

  private render(args: {
    thread: ThreadResponse;
    rows: readonly TimelineRow[];
    pendingSteers: readonly TimelineRow[];
    olderHistory: boolean;
    settled: boolean;
    verbose: boolean;
  }): void {
    const format = this.options.formatTimeline ?? formatTimelineForTerminal;
    const style = { color: this.color, verbose: args.verbose };
    if (
      args.olderHistory &&
      !this.olderNotePrinted &&
      this.printedKeys.size === 0
    ) {
      this.olderNotePrinted = true;
      this.print(
        `older:${this.generation}`,
        dim(
          `Older turns are not shown. Read them with: bb thread log --all ${args.thread.id}`,
          this.color,
        ),
      );
    }
    const plan = planPrinting({
      segments: splitSegments(args.rows),
      settled: args.settled,
      printedKeys: this.printedKeys,
    });
    for (const segment of plan.print) {
      this.printedKeys.add(segment.key);
      this.print(
        `${this.generation}:${segment.key}`,
        format(segment.rows, style),
      );
    }
    const liveRows = [
      ...plan.live.flatMap((segment) => segment.rows),
      ...args.pendingSteers,
    ];
    this.update({
      liveText: liveRows.length === 0 ? "" : format(liveRows, style),
      liveStartedAt: plan.live[0]?.rows[0]?.createdAt ?? null,
    });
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

  private async loadComposerContext(): Promise<void> {
    const generation = this.generation;
    const { sdk, folder } = this.options;
    const threadId = this.state.threadId;
    try {
      let execution: ExecutionSettings = NO_EXECUTION;
      if (threadId !== null) {
        const options = await sdk.threads.defaultExecutionOptions({ threadId });
        execution = {
          providerId: this.state.thread?.providerId ?? null,
          model: options?.model ?? null,
          reasoningLevel: options?.reasoningLevel ?? null,
          permissionMode: options?.permissionMode ?? null,
        };
      } else if (folder.projectId !== null) {
        const [next, remembered] = await Promise.all([
          sdk.projects.newThreadExecution({
            projectId: folder.projectId,
            hostId: folder.hostId,
            ...(folder.providerId === null
              ? {}
              : { providerId: folder.providerId }),
            ...(folder.model === null ? {} : { model: folder.model }),
          }),
          sdk.projects
            .defaultExecutionOptions({ projectId: folder.projectId })
            .catch(() => null),
        ]);
        const sameProvider = remembered?.providerId === next.providerId;
        execution = {
          providerId: next.providerId,
          model: next.model,
          reasoningLevel: sameProvider ? remembered.reasoningLevel : null,
          permissionMode: remembered?.permissionMode ?? null,
        };
      }
      if (generation !== this.generation) return;
      this.update({ execution });
      const providerId =
        execution.providerId ?? this.state.thread?.providerId ?? null;
      const [catalog, commands] = await Promise.all([
        sdk.providers.models({
          hostId: folder.hostId,
          ...(folder.projectId === null ? {} : { projectId: folder.projectId }),
          ...(providerId === null ? {} : { providerId }),
        }),
        folder.projectId === null || providerId === null
          ? Promise.resolve({ commands: [] as ProviderCommand[] })
          : sdk.projects.commands({
              projectId: folder.projectId,
              provider: providerId,
              hostId: folder.hostId,
            }),
      ]);
      if (generation !== this.generation) return;
      this.update({
        permissionCeiling: catalog.permissionCeiling,
        models: catalog.models,
        ...(this.state.serverCommands.length === 0
          ? { serverCommands: commands.commands }
          : {}),
      });
    } catch {
      return;
    }
  }

  setComposer(patch: Partial<ComposerSettings>): void {
    this.update({ composer: { ...this.state.composer, ...patch } });
  }

  effectiveMode(): ComposerMode {
    return (
      this.state.composer.mode ?? {
        kind: "permission",
        mode: this.state.execution.permissionMode ?? "accept-edits",
      }
    );
  }

  setVerbose(verbose: boolean): void {
    this.update({ verbose });
    this.scheduleRefresh();
    if (verbose) void this.printLastTurnDetails();
  }

  private async printLastTurnDetails(): Promise<void> {
    const threadId = this.state.threadId;
    if (threadId === null) return;
    const generation = this.generation;
    try {
      const timeline = await this.options.sdk.threads.timeline({
        threadId,
        segmentLimit: 1,
        includeNestedRows: true,
      });
      const last = splitSegments(timeline.rows).at(-1);
      if (generation !== this.generation || last === undefined) return;
      const format = this.options.formatTimeline ?? formatTimelineForTerminal;
      this.print(
        `details:${randomUUID()}`,
        `${dim("── Details of the last turn ──", this.color)}\n${format(
          last.rows,
          {
            color: this.color,
            verbose: true,
          },
        )}`,
      );
    } catch (error: unknown) {
      this.update({ notice: { kind: "error", text: errorMessage(error) } });
    }
  }

  async searchPaths(
    query: string,
  ): Promise<{ path: string; entryKind: "file" | "directory" }[]> {
    const { sdk, folder } = this.options;
    if (folder.projectId === null) return [];
    const environmentId = this.state.thread?.environmentId ?? null;
    const result = await sdk.projects.paths({
      projectId: folder.projectId,
      ...(environmentId === null
        ? { hostId: folder.hostId }
        : { environmentId }),
      ...(query === "" ? {} : { query }),
      includeFiles: true,
      includeDirectories: true,
      limit: 8,
    });
    return result.paths.map((entry) => ({
      path:
        entry.kind === "directory"
          ? `${entry.path.replace(/\/+$/, "")}/`
          : entry.path,
      entryKind: entry.kind === "directory" ? "directory" : "file",
    }));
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

  private spawnPermissionMode(): { permissionMode?: PermissionMode } {
    const mode = this.effectiveMode();
    return mode.kind === "permission" ? { permissionMode: mode.mode } : {};
  }

  private sendOverrides(): {
    model?: string;
    reasoningLevel?: ReasoningLevel;
    permissionMode?: PermissionMode;
  } {
    const { composer } = this.state;
    return {
      ...(composer.model === null ? {} : { model: composer.model }),
      ...(composer.reasoningLevel === null
        ? {}
        : { reasoningLevel: composer.reasoningLevel }),
      ...(composer.mode?.kind === "permission"
        ? { permissionMode: composer.mode.mode }
        : {}),
    };
  }

  async submitPrompt(
    text: string,
    paths: readonly AcceptedPath[] = [],
  ): Promise<void> {
    const input = buildPromptInput({
      text,
      mode: this.effectiveMode(),
      serverCommands: this.state.serverCommands,
      paths,
    });
    const threadId = this.state.threadId;
    const { sdk, folder } = this.options;
    if (threadId !== null) {
      await this.act("Sending…", async () => {
        await sdk.threads.send({
          threadId,
          input,
          mode: "steer-if-active",
          ...this.sendOverrides(),
        });
        await this.refreshNow();
      });
      return;
    }
    const projectId = folder.projectId;
    if (projectId === null) {
      this.update({ notice: this.noProjectNotice() });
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
        ...this.sendOverrides(),
        ...this.spawnPermissionMode(),
        input,
        environment: {
          type: "host",
          hostId: folder.hostId,
          workspace: { type: "unmanaged", path: folder.folder },
        },
      }),
    );
    if (created !== undefined) await this.continueIn(created.id);
  }

  private async continueIn(threadId: string): Promise<void> {
    this.generation += 1;
    this.printedKeys = new Set();
    this.update({ threadId });
    this.unsubscribeThread?.();
    this.unsubscribeThread = this.options.sdk.subscribe({
      event: "thread:changed",
      threadId,
      callback: () => this.scheduleRefresh(),
    });
    await this.refreshNow();
    void this.loadComposerContext();
  }

  async editLastMessage(text: string): Promise<void> {
    const threadId = this.requireThread("Editing");
    if (threadId === null) return;
    await this.act("Editing your last message…", async () => {
      await this.options.sdk.threads.editMessage({
        threadId,
        operationId: randomUUID(),
        input: buildPromptInput({
          text,
          mode: this.effectiveMode(),
          serverCommands: this.state.serverCommands,
          paths: [],
        }),
        ...this.sendOverrides(),
      });
      this.print(
        `edit:${randomUUID()}`,
        dim(
          "── Your last message was edited; the turn reruns below ──",
          this.color,
        ),
      );
      await this.refreshNow();
    });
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

  async clearContext(): Promise<void> {
    const threadId = this.requireThread("/clear");
    if (threadId === null) return;
    await this.act("Clearing context…", async () => {
      await this.options.sdk.threads.clearContext({ threadId });
      await this.refreshNow();
    });
  }

  async retry(): Promise<void> {
    const threadId = this.requireThread("/retry");
    if (threadId === null) return;
    if (this.state.thread?.failedTurn === null) {
      this.update({
        notice: { kind: "error", text: "There is no failed turn to retry." },
      });
      return;
    }
    await this.act("Retrying…", async () => {
      await this.options.sdk.threads.retry({ threadId });
      await this.refreshNow();
    });
  }

  async cancelPlan(): Promise<void> {
    const threadId = this.requireThread("/cancel-plan");
    if (threadId === null) return;
    if (this.state.composer.mode?.kind === "plan")
      this.setComposer({ mode: null });
    await this.act("Leaving plan mode…", async () => {
      await this.options.sdk.threads.cancelPlan({ threadId });
      await this.refreshNow();
    });
  }

  async sendQueuedNow(queuedMessageId: string): Promise<void> {
    const threadId = this.requireThread("/queue");
    if (threadId === null) return;
    await this.act("Sending queued message…", async () => {
      await this.options.sdk.threads.queuedMessages.send({
        threadId,
        queuedMessageId,
        mode: "auto",
      });
      await this.refreshNow();
    });
  }

  async deleteQueued(queuedMessageId: string): Promise<void> {
    const threadId = this.requireThread("/queue");
    if (threadId === null) return;
    await this.act("Deleting queued message…", async () => {
      await this.options.sdk.threads.queuedMessages.delete({
        threadId,
        queuedMessageId,
      });
      await this.refreshNow();
    });
  }

  async stopBackgroundCommand(itemId: string): Promise<void> {
    const threadId = this.requireThread("/tasks");
    if (threadId === null) return;
    await this.act("Stopping background command…", async () => {
      await this.options.sdk.threads.experimental_backgroundTasks.stop({
        threadId,
        itemId,
      });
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
