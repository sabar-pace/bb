import type { PendingInteraction } from "@bb/domain";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadSession } from "../src/session.js";
import { commandApproval } from "./fixtures.js";
import { createFakeSdk, createSession, printedTexts } from "./fake-sdk.js";

const sessions: ThreadSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
});

function track(session: ThreadSession): ThreadSession {
  sessions.push(session);
  return session;
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("ThreadSession", () => {
  it("opens a thread and prints its finished turns, machine, usage and pending interactions", async () => {
    const fake = createFakeSdk();
    const approval = commandApproval();
    fake.setInteractions([
      approval,
      { ...approval, id: "int_done", status: "resolved" } as PendingInteraction,
    ]);
    fake.setTimelineRows(2);
    const session = track(createSession(fake));
    await session.open("thr_1");
    await settle();
    const state = session.getState();
    expect(printedTexts(session)).toEqual(["── Thread thr_1 ──", "rows:1"]);
    expect(state.liveText).toBe("rows:1");
    expect(state.machineName).toBe("sabar-dev-box");
    expect(state.contextUsage).toEqual({
      used: 12_000,
      window: 200_000,
      compactionOfferAt: null,
    });
    expect(state.interactions.map((interaction) => interaction.id)).toEqual([
      "int_command",
    ]);
    expect(state.execution).toMatchObject({
      model: "opus",
      reasoningLevel: "high",
      permissionMode: "accept-edits",
    });
    expect(state.models.map((model) => model.model)).toEqual(["opus", "haiku"]);
    expect(state.serverCommands.map((command) => command.name)).toEqual([
      "review",
    ]);
    expect(state.lastUserMessage).toBe("message 1");
    expect(
      fake.subscriptions.find((s) => s.event === "thread:changed")?.threadId,
    ).toBe("thr_1");
  });

  it("keeps the running turn live and prints it once it settles", async () => {
    const fake = createFakeSdk();
    fake.setThreadStatus("active");
    fake.setTimelineRows(2);
    const session = track(createSession(fake));
    await session.open("thr_1");
    expect(printedTexts(session)).toEqual(["── Thread thr_1 ──", "rows:1"]);
    expect(session.getState().liveText).toBe("rows:1");
    fake.setThreadStatus("idle");
    await session.refreshNow();
    expect(printedTexts(session)).toEqual([
      "── Thread thr_1 ──",
      "rows:1",
      "rows:1",
    ]);
    expect(session.getState().liveText).toBe("");
    await session.refreshNow();
    expect(printedTexts(session)).toHaveLength(3);
  });

  it("coalesces a burst of change events into one more read", async () => {
    const fake = createFakeSdk();
    const session = track(createSession(fake));
    await session.open("thr_1");
    fake.threads.timeline.mockClear();
    fake.holdReads(true);
    fake.emit("thread:changed");
    fake.emit("thread:changed");
    fake.emit("thread:changed");
    expect(fake.threads.timeline).toHaveBeenCalledTimes(1);
    fake.holdReads(false);
    fake.setTimelineRows(4);
    fake.releaseReads();
    await settle();
    expect(fake.threads.timeline).toHaveBeenCalledTimes(2);
    expect(printedTexts(session)).toHaveLength(5);
  });

  it("drops a slow read of the previous thread after switching", async () => {
    const fake = createFakeSdk();
    const session = track(createSession(fake));
    await session.open("thr_1");
    fake.holdReads(true);
    fake.emit("thread:changed");
    session.startNew();
    fake.releaseReads();
    await settle();
    expect(session.getState()).toMatchObject({
      threadId: null,
      liveText: "",
      thread: null,
    });
    expect(printedTexts(session).at(-1)).toBe(
      "── New thread in /dev/project ──",
    );
    expect(fake.subscriptions.some((s) => s.event === "thread:changed")).toBe(
      false,
    );
  });

  it("creates the first thread in the folder on this machine", async () => {
    const fake = createFakeSdk();
    const session = track(
      createSession(fake, { providerId: "codex", model: "gpt" }),
    );
    session.startNew();
    await settle();
    expect(session.getState().execution.permissionMode).toBe("auto");
    await session.submitPrompt("fix the build");
    expect(fake.threads.spawn).toHaveBeenCalledWith({
      origin: "cli",
      projectId: "proj_1",
      providerId: "codex",
      model: "gpt",
      permissionMode: "auto",
      input: [{ type: "text", text: "fix the build", mentions: [] }],
      environment: {
        type: "host",
        hostId: "host_laptop",
        workspace: { type: "unmanaged", path: "/dev/project" },
      },
    });
    expect(session.getState().threadId).toBe("thr_new");
  });

  it("refuses to create a thread when the folder is in no project", async () => {
    const fake = createFakeSdk();
    const session = track(createSession(fake, { projectId: null }));
    session.startNew();
    expect(session.getState().notice?.text).toContain(
      "bb project create --root /dev/project",
    );
    await session.submitPrompt("hello");
    expect(fake.threads.spawn).not.toHaveBeenCalled();
    expect(session.getState().notice?.kind).toBe("error");
  });

  it("steers a running thread with follow-up prompts", async () => {
    const fake = createFakeSdk();
    const session = track(createSession(fake));
    await session.open("thr_1");
    await session.submitPrompt("also update the docs");
    expect(fake.threads.send).toHaveBeenCalledWith({
      threadId: "thr_1",
      input: [{ type: "text", text: "also update the docs", mentions: [] }],
      mode: "steer-if-active",
    });
    expect(session.getState().busy).toBeNull();
  });

  it("sends the picked model, effort and mode, and plan mode as /plan", async () => {
    const fake = createFakeSdk();
    const session = track(createSession(fake));
    await session.open("thr_1");
    session.setComposer({
      model: "haiku",
      reasoningLevel: "low",
      mode: { kind: "permission", mode: "auto" },
    });
    await session.submitPrompt("go");
    expect(fake.threads.send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        model: "haiku",
        reasoningLevel: "low",
        permissionMode: "auto",
      }),
    );
    session.setComposer({ mode: { kind: "plan" } });
    await session.submitPrompt("think first");
    const last = fake.threads.send.mock.calls.at(-1) as unknown as [
      { input: unknown; permissionMode?: string },
    ];
    expect(last[0].permissionMode).toBeUndefined();
    expect(last[0].input).toEqual([
      {
        type: "text",
        text: "/plan think first",
        mentions: [
          expect.objectContaining({
            start: 0,
            end: 5,
            resource: expect.objectContaining({ name: "plan" }),
          }),
        ],
      },
    ]);
  });

  it("drops back from plan mode once the plan is approved", async () => {
    const fake = createFakeSdk();
    const session = track(createSession(fake));
    await session.open("thr_1");
    session.setComposer({ mode: { kind: "plan" } });
    fake.setTimelineExtras({
      activePromptMode: {
        mode: "plan",
        providerId: "claude-code",
        prompt: "x",
      },
    });
    await session.refreshNow();
    expect(session.effectiveMode()).toEqual({ kind: "plan" });
    fake.setTimelineExtras({});
    await session.refreshNow();
    expect(session.effectiveMode()).toEqual({
      kind: "permission",
      mode: "accept-edits",
    });
  });

  it("edits the last message with a fresh operation id", async () => {
    const fake = createFakeSdk();
    const session = track(createSession(fake));
    await session.open("thr_1");
    await session.editLastMessage("message 0, but better");
    expect(fake.threads.editMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thr_1",
        operationId: expect.any(String),
        input: [{ type: "text", text: "message 0, but better", mentions: [] }],
      }),
    );
  });

  it("retries only a failed turn", async () => {
    const fake = createFakeSdk();
    const session = track(createSession(fake));
    await session.open("thr_1");
    await session.retry();
    expect(fake.threads.retry).not.toHaveBeenCalled();
    expect(session.getState().notice?.text).toBe(
      "There is no failed turn to retry.",
    );
    fake.setThreadExtras({ failedTurn: { turnRequestId: "req_1" } });
    await session.refreshNow();
    await session.retry();
    expect(fake.threads.retry).toHaveBeenCalledWith({ threadId: "thr_1" });
  });

  it("reads queued messages, todos, background commands and the fallback notice", async () => {
    const fake = createFakeSdk();
    fake.setThreadExtras({ queuedMessageCount: 1 });
    fake.setTimelineExtras({
      pendingTodos: {
        items: [{ id: "t1", text: "Write tests", status: "in_progress" }],
      },
      activeBackgroundCommands: [
        {
          itemId: "item_1",
          description: "npm run dev",
          taskStatus: "running",
          stoppable: true,
        },
      ],
      modelFallback: {
        originalModel: "opus",
        fallbackModel: "sonnet",
        reason: "overloaded",
        message: "Opus is overloaded; using Sonnet.",
        detectedAt: "2026-12-17T00:00:00Z",
      },
      activePromptMode: {
        mode: "plan",
        providerId: "claude-code",
        prompt: "x",
      },
    });
    const session = track(createSession(fake));
    await session.open("thr_1");
    const state = session.getState();
    expect(state.queued.map((message) => message.id)).toEqual(["queued_1"]);
    expect(state.todos?.items[0]?.text).toBe("Write tests");
    expect(state.backgroundCommands[0]?.itemId).toBe("item_1");
    expect(state.modelFallback?.fallbackModel).toBe("sonnet");
    expect(state.planActive).toBe(true);
    await session.sendQueuedNow("queued_1");
    expect(fake.threads.queuedMessages.send).toHaveBeenCalledWith({
      threadId: "thr_1",
      queuedMessageId: "queued_1",
      mode: "auto",
    });
    await session.deleteQueued("queued_1");
    expect(fake.threads.queuedMessages.delete).toHaveBeenCalledWith({
      threadId: "thr_1",
      queuedMessageId: "queued_1",
    });
    await session.stopBackgroundCommand("item_1");
    expect(fake.threads.experimental_backgroundTasks.stop).toHaveBeenCalledWith(
      { threadId: "thr_1", itemId: "item_1" },
    );
  });

  it("prints the last turn with full details when details turn on", async () => {
    const fake = createFakeSdk();
    fake.setTimelineRows(2);
    const session = track(createSession(fake));
    await session.open("thr_1");
    session.setVerbose(true);
    await settle();
    expect(fake.threads.timeline).toHaveBeenCalledWith({
      threadId: "thr_1",
      segmentLimit: 1,
      includeNestedRows: true,
    });
    expect(printedTexts(session).at(-1)).toBe(
      "── Details of the last turn ──\nrows:1",
    );
    expect(session.getState().verbose).toBe(true);
  });

  it("searches workspace paths and marks folders with a slash", async () => {
    const fake = createFakeSdk();
    const session = track(createSession(fake));
    await session.open("thr_1");
    expect(await session.searchPaths("src")).toEqual([
      { path: "src/index.ts", entryKind: "file" },
      { path: "src/lib/", entryKind: "directory" },
    ]);
    expect(fake.projects.paths).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj_1",
        environmentId: "env_1",
        query: "src",
      }),
    );
  });

  it("shows a failed action as an error and clears the busy label", async () => {
    const fake = createFakeSdk();
    fake.threads.send.mockRejectedValueOnce(new Error("Thread is archived"));
    const session = track(createSession(fake));
    await session.open("thr_1");
    await session.submitPrompt("hi");
    expect(session.getState()).toMatchObject({
      busy: null,
      notice: { kind: "error", text: "Thread is archived" },
    });
  });

  it("moves the thread and reports where it went", async () => {
    const fake = createFakeSdk();
    const session = track(createSession(fake));
    await session.open("thr_1");
    await session.move("sabar-dev-box", null);
    expect(fake.threads.move).toHaveBeenCalledWith({
      threadId: "thr_1",
      hostId: "host_box",
    });
    expect(session.getState().notice?.text).toContain(
      "sabar-dev-box:/home/ubuntu/x",
    );
    await session.move("nowhere", null);
    expect(session.getState().notice).toEqual({
      kind: "error",
      text: "No machine named nowhere",
    });
  });

  it("asks for a thread before /compact", async () => {
    const fake = createFakeSdk();
    const session = track(createSession(fake));
    session.startNew();
    await session.compact();
    expect(fake.threads.compact).not.toHaveBeenCalled();
    expect(session.getState().notice?.text).toContain(
      "/compact needs a thread",
    );
  });

  it("rereads the thread after the realtime socket reconnects", async () => {
    const fake = createFakeSdk();
    const session = track(createSession(fake));
    await session.open("thr_1");
    fake.threads.timeline.mockClear();
    fake.emit("realtime:connection", {
      state: "disconnected",
      reconnected: false,
      reconnectDelayMs: 1000,
    });
    expect(session.getState().connection).toBe("disconnected");
    fake.emit("realtime:connection", {
      state: "connected",
      reconnected: true,
      reconnectDelayMs: null,
    });
    await settle();
    expect(fake.threads.timeline).toHaveBeenCalledTimes(1);
    expect(session.getState().connection).toBe("connected");
  });

  it("reports a failed read without losing what is on screen", async () => {
    const fake = createFakeSdk();
    const session = track(createSession(fake));
    await session.open("thr_1");
    fake.threads.timeline.mockRejectedValueOnce(new Error("socket hang up"));
    await session.refreshNow();
    expect(printedTexts(session)).toEqual(["── Thread thr_1 ──", "rows:1"]);
    expect(session.getState().notice?.text).toContain("socket hang up");
  });
});
