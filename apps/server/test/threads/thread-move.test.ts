import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { getThread } from "@bb/db";
import { listEvents } from "@bb/db/testing";
import { THREAD_MOVE_TARGET_NOT_EMPTY } from "@bb/host-daemon-contract";
import { describe, expect, it } from "vitest";
import { internalAuthHeaders } from "../helpers/commands.js";
import { registerHostRpcResponder } from "../helpers/host-rpc.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
  seedThreadRuntimeState,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";
import { THREAD_MOVE_OPERATION } from "../../src/services/threads/thread-move.js";

const ARCHIVE = Buffer.from("pretend this is a tar archive of the thread");
const ARCHIVE_SHA = createHash("sha256").update(ARCHIVE).digest("hex");

function fixture(
  harness: TestAppHarness,
  args: {
    providerId?: string;
    status?: "idle" | "active";
  } = {},
) {
  const a = seedHostSession(harness.deps, { id: "host-laptop", name: "laptop" });
  const b = seedHostSession(harness.deps, { id: "host-box", name: "box" });
  const { project } = seedProjectWithSource(harness.deps, { hostId: a.host.id });
  const fromEnvironment = seedEnvironment(harness.deps, {
    hostId: a.host.id,
    projectId: project.id,
    path: "/work/monorepo",
  });
  const toEnvironment = seedEnvironment(harness.deps, {
    hostId: b.host.id,
    projectId: project.id,
    path: "/work/monorepo",
  });
  const thread = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: fromEnvironment.id,
    providerId: args.providerId ?? "claude-code",
    status: args.status ?? "idle",
  });
  seedThreadRuntimeState(harness.deps, {
    environmentId: fromEnvironment.id,
    providerThreadId: "11111111-2222-3333-4444-555555555555",
    threadId: thread.id,
  });
  return { a, b, fromEnvironment, toEnvironment, thread };
}

function move(
  harness: TestAppHarness,
  threadId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return Promise.resolve(
    harness.app.request(`/api/v1/threads/${threadId}/move`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

describe("thread move", () => {
  it("packs on the source, unpacks on the target and repoints the thread", async () => {
    await withTestHarness(async (harness) => {
      const { a, b, toEnvironment, thread } = fixture(harness);
      const seen: { sourceDownload?: number; downloaded?: string } = {};

      registerHostRpcResponder(harness, {
        hostId: a.host.id,
        sessionId: a.session.id,
        handle: async (message) => {
          if (message.command.type !== "thread_move.pack") {
            throw new Error(`unexpected ${message.command.type}`);
          }
          expect(message.command.workspacePath).toBe("/work/monorepo");
          expect(message.command.claudeSessionId).toBe(
            "11111111-2222-3333-4444-555555555555",
          );
          const upload = await harness.app.request(message.command.uploadPath, {
            method: "PUT",
            headers: {
              ...(internalAuthHeaders(harness, { hostId: a.host.id }) as Record<
                string,
                string
              >),
              "content-type": "application/x-tar",
              "content-length": String(ARCHIVE.byteLength),
              "x-bb-artifact-sha256": ARCHIVE_SHA,
            },
            body: ARCHIVE,
          });
          expect(upload.status).toBe(204);
          // On the server's own machine the daemon shares the server's data
          // dir, and it removes its own pack work dir after uploading.
          await rm(
            join(harness.config.dataDir, "thread-moves", message.command.moveId),
            { recursive: true, force: true },
          );
          return {
            ok: true,
            result: {
              sha256: ARCHIVE_SHA,
              sizeBytes: ARCHIVE.byteLength,
              fileCount: 3,
              claudeSessionIncluded: true,
            },
          };
        },
      });
      registerHostRpcResponder(harness, {
        hostId: b.host.id,
        sessionId: b.session.id,
        handle: async (message) => {
          if (message.command.type !== "thread_move.unpack") {
            throw new Error(`unexpected ${message.command.type}`);
          }
          expect(message.command.targetPath).toBe("/work/monorepo");
          const asSource = await harness.app.request(
            message.command.archive.downloadPath,
            { headers: internalAuthHeaders(harness, { hostId: a.host.id }) },
          );
          seen.sourceDownload = asSource.status;
          const download = await harness.app.request(
            message.command.archive.downloadPath,
            { headers: internalAuthHeaders(harness, { hostId: b.host.id }) },
          );
          seen.downloaded = Buffer.from(await download.arrayBuffer()).toString();
          return {
            ok: true,
            result: { fileCount: 3, removedCount: 0, claudeSessionRestored: true },
          };
        },
      });

      const response = await move(harness, thread.id, { hostId: b.host.id });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true,
        fromHostId: a.host.id,
        toHostId: b.host.id,
        toPath: "/work/monorepo",
        environmentId: toEnvironment.id,
        sessionMoved: true,
      });
      expect(seen.sourceDownload).toBe(403);
      expect(seen.downloaded).toBe(ARCHIVE.toString());
      expect(getThread(harness.db, thread.id)?.environmentId).toBe(
        toEnvironment.id,
      );
      const operations = listEvents(harness.db, { threadId: thread.id })
        .filter((event) => event.type === "system/operation")
        .map((event) => String(event.data));
      expect(operations).toEqual([
        expect.stringContaining(`"operation":"${THREAD_MOVE_OPERATION}"`),
      ]);
    });
  });

  it("refuses an upload from a machine that is not the move's source", async () => {
    await withTestHarness(async (harness) => {
      const { a, b, thread } = fixture(harness);
      let forgedStatus = 0;
      registerHostRpcResponder(harness, {
        hostId: a.host.id,
        sessionId: a.session.id,
        handle: async (message) => {
          if (message.command.type !== "thread_move.pack") {
            throw new Error(`unexpected ${message.command.type}`);
          }
          const forged = await harness.app.request(message.command.uploadPath, {
            method: "PUT",
            headers: {
              ...(internalAuthHeaders(harness, { hostId: b.host.id }) as Record<
                string,
                string
              >),
              "content-length": String(ARCHIVE.byteLength),
              "x-bb-artifact-sha256": ARCHIVE_SHA,
            },
            body: ARCHIVE,
          });
          forgedStatus = forged.status;
          return { ok: false, errorCode: "thread_move_failed", errorMessage: "stop" };
        },
      });

      const response = await move(harness, thread.id, { hostId: b.host.id });
      expect(response.ok).toBe(false);
      expect(forgedStatus).toBe(403);
      expect(getThread(harness.db, thread.id)?.environmentId).not.toBeNull();
    });
  });

  it("reports a target folder with files as a conflict the caller can resolve", async () => {
    await withTestHarness(async (harness) => {
      const { a, b, fromEnvironment, thread } = fixture(harness);
      registerHostRpcResponder(harness, {
        hostId: a.host.id,
        sessionId: a.session.id,
        handle: async (message) => {
          if (message.command.type !== "thread_move.pack") {
            throw new Error(`unexpected ${message.command.type}`);
          }
          const upload = await harness.app.request(message.command.uploadPath, {
            method: "PUT",
            headers: {
              ...(internalAuthHeaders(harness, { hostId: a.host.id }) as Record<
                string,
                string
              >),
              "content-length": String(ARCHIVE.byteLength),
              "x-bb-artifact-sha256": ARCHIVE_SHA,
            },
            body: ARCHIVE,
          });
          expect(upload.status).toBe(204);
          return {
            ok: true,
            result: {
              sha256: ARCHIVE_SHA,
              sizeBytes: ARCHIVE.byteLength,
              fileCount: 3,
              claudeSessionIncluded: true,
            },
          };
        },
      });
      registerHostRpcResponder(harness, {
        hostId: b.host.id,
        sessionId: b.session.id,
        handle: async () => ({
          ok: false,
          errorCode: THREAD_MOVE_TARGET_NOT_EMPTY,
          errorMessage: "/work/monorepo already has files.",
        }),
      });

      const response = await move(harness, thread.id, { hostId: b.host.id });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: THREAD_MOVE_TARGET_NOT_EMPTY,
        message: expect.stringContaining("--replace"),
      });
      expect(getThread(harness.db, thread.id)?.environmentId).toBe(
        fromEnvironment.id,
      );
    });
  });

  it("refuses a busy thread unless asked to stop it", async () => {
    await withTestHarness(async (harness) => {
      const { b, fromEnvironment, thread } = fixture(harness, { status: "active" });
      const response = await move(harness, thread.id, { hostId: b.host.id });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "thread_busy" });
      expect(getThread(harness.db, thread.id)?.environmentId).toBe(
        fromEnvironment.id,
      );
    });
  });

  it("refuses to move a session it cannot carry", async () => {
    await withTestHarness(async (harness) => {
      const { b, thread } = fixture(harness, { providerId: "codex" });
      const response = await move(harness, thread.id, { hostId: b.host.id });
      expect(response.status).toBe(409);
      expect((await response.json()).message).toMatch(/only Claude Code/u);
    });
  });
});
