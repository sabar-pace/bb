import { getLastStoredProviderThreadId, getThread } from "@bb/db";
import { listEvents } from "@bb/db/testing";
import { describe, expect, it } from "vitest";
import { resolveExistingThreadPermissionMode } from "../../src/services/threads/thread-execution-plan.js";
import {
  reportQueuedCommandSuccess,
  waitForQueuedCommand,
} from "../helpers/commands.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const SESSION_ID = "11111111-2222-3333-4444-555555555555";

function adopt(
  harness: TestAppHarness,
  body: Record<string, unknown>,
): Promise<Response> {
  return Promise.resolve(
    harness.app.request("/api/v1/threads/adopt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

async function waitForStatus(
  harness: TestAppHarness,
  threadId: string,
  status: string,
): Promise<string | undefined> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const current = getThread(harness.deps.db, threadId)?.status;
    if (current === status) return current;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return getThread(harness.deps.db, threadId)?.status;
}

describe("thread adopt", () => {
  it("creates an idle thread that owns the session, and refuses the same session twice", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-laptop",
        name: "laptop",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/work/demo",
      });
      const body = {
        projectId: project.id,
        hostId: host.id,
        path: "/work/demo",
        providerId: "claude-code",
        sessionId: SESSION_ID,
        model: "claude-test-model",
      };

      const created = await adopt(harness, body);
      expect(created.status).toBe(201);
      const thread = (await created.json()) as { id: string };
      expect(await waitForStatus(harness, thread.id, "idle")).toBe("idle");
      const stored = getThread(harness.deps.db, thread.id);
      expect(stored?.environmentId).toBe(environment.id);
      expect(stored?.modelOverride).toBe("claude-test-model");
      const identities = listEvents(harness.db, { threadId: thread.id }).filter(
        (event) => event.type === "thread/identity",
      );
      expect(identities.map((event) => event.providerThreadId)).toEqual([
        SESSION_ID,
      ]);

      const again = await adopt(harness, body);
      expect(again.status).toBe(409);
      expect(await again.text()).toContain(thread.id);
    });
  });

  it("imports the session's history, and --replace moves the session to a new thread", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-laptop",
        name: "laptop",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/work/demo",
      });
      const body = {
        projectId: project.id,
        hostId: host.id,
        path: "/work/demo",
        providerId: "claude-code",
        sessionId: SESSION_ID,
        model: "claude-test-model",
      };
      const first = (await (await adopt(harness, body)).json()) as {
        id: string;
      };
      expect(await waitForStatus(harness, first.id, "idle")).toBe("idle");
      const mode = resolveExistingThreadPermissionMode(harness.deps, first.id);

      const pending = adopt(harness, {
        ...body,
        replace: true,
        history: [
          {
            status: "completed",
            entries: [
              { kind: "user", at: 1_000, text: "fix the build" },
              { kind: "command", at: 2_000, command: "make", failed: true },
              { kind: "user", at: 3_000, text: "also lint" },
              { kind: "compaction", at: 4_000 },
              { kind: "agent", at: 5_000, text: "Both pass now." },
            ],
          },
        ],
      });
      const release = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.stop" && command.threadId === first.id,
      );
      expect(release.command).toMatchObject({ intent: "release" });
      expect(getLastStoredProviderThreadId(harness.db, first.id)).toBe(
        SESSION_ID,
      );
      await reportQueuedCommandSuccess(harness, release, {
        providerCheckpointId: null,
      });
      const response = await pending;
      expect(response.status).toBe(201);
      const second = (await response.json()) as { id: string };
      expect(await waitForStatus(harness, second.id, "idle")).toBe("idle");

      expect(getThread(harness.deps.db, first.id)?.archivedAt).not.toBeNull();
      expect(getLastStoredProviderThreadId(harness.db, first.id)).toBeNull();
      expect(getLastStoredProviderThreadId(harness.db, second.id)).toBe(
        SESSION_ID,
      );
      expect(getThread(harness.deps.db, second.id)?.titleFallback).toBe(
        "fix the build",
      );
      expect(resolveExistingThreadPermissionMode(harness.deps, second.id)).toBe(
        mode,
      );

      const timeline = await harness.app.request(
        `/api/v1/threads/${second.id}/timeline`,
      );
      expect(timeline.status).toBe(200);
      const text = await timeline.text();
      for (const shown of ["fix the build", "also lint", "Both pass now."]) {
        expect(text).toContain(shown);
      }
      const imported = listEvents(harness.db, { threadId: second.id }).filter(
        (event) => event.createdAt <= 5_000,
      );
      expect(imported.map((event) => event.type)).toEqual([
        "client/turn/requested",
        "turn/started",
        "turn/input/accepted",
        "item/completed",
        "client/turn/requested",
        "turn/input/accepted",
        "thread/compacted",
        "item/completed",
        "turn/completed",
      ]);
    });
  });
});
