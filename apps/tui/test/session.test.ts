import type { PendingInteraction } from "@bb/domain";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadSession } from "../src/session.js";
import { commandApproval } from "./fixtures.js";
import { createFakeSdk, createSession } from "./fake-sdk.js";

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
  it("opens a thread and shows its transcript, machine, usage and pending interactions", async () => {
    const fake = createFakeSdk();
    const approval = commandApproval();
    fake.setInteractions([
      approval,
      { ...approval, id: "int_done", status: "resolved" } as PendingInteraction,
    ]);
    const session = track(createSession(fake));
    await session.open("thr_1");
    await settle();
    const state = session.getState();
    expect(state.transcript).toBe("rows:1");
    expect(state.machineName).toBe("sabar-dev-box");
    expect(state.contextUsage).toEqual({ used: 12_000, window: 200_000 });
    expect(state.interactions.map((interaction) => interaction.id)).toEqual([
      "int_command",
    ]);
    expect(state.model).toBe("opus");
    expect(
      fake.subscriptions.find((s) => s.event === "thread:changed")?.threadId,
    ).toBe("thr_1");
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
    expect(session.getState().transcript).toBe("rows:4");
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
      transcript: "",
      thread: null,
    });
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
    await session.submitPrompt("fix the build");
    expect(fake.threads.spawn).toHaveBeenCalledWith({
      origin: "cli",
      projectId: "proj_1",
      providerId: "codex",
      model: "gpt",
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

  it("asks for a thread before /move or /compact", async () => {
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
    expect(session.getState().transcript).toBe("rows:1");
    expect(session.getState().notice?.text).toContain("socket hang up");
  });
});
