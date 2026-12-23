import { getThread } from "@bb/db";
import { listEvents } from "@bb/db/testing";
import { describe, expect, it } from "vitest";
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
});
