import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { THREAD_MOVE_ARCHIVE_MAX_BYTES } from "@bb/host-daemon-contract";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import type { AppDeps } from "../types.js";
import {
  recordThreadMoveUpload,
  resolveThreadMoveDownload,
  resolveThreadMoveUpload,
  type ThreadMoveSlotLookup,
} from "../services/threads/thread-move.js";
import { getAuthenticatedDaemon } from "./auth.js";

function requireSlot(lookup: ThreadMoveSlotLookup, action: string) {
  if (lookup.outcome === "forbidden") {
    throw new ApiError(
      403,
      "thread_move_forbidden",
      `Only the machine taking part in this move can ${action} its archive`,
    );
  }
  if (lookup.outcome === "not_found") {
    throw new ApiError(404, "thread_move_not_found", "No active move has this archive");
  }
  return lookup.slot;
}

/**
 * The source machine of a thread move uploads the packed thread here, and the
 * target machine downloads it. Each move allows one upload, by its source
 * machine, and downloads only by its target machine.
 */
export function registerInternalThreadMoveRoutes(app: Hono, _deps: AppDeps): void {
  app.put("/thread-moves/:moveId/archive", async (context) => {
    const daemon = getAuthenticatedDaemon(context);
    const slot = requireSlot(
      resolveThreadMoveUpload(context.req.param("moveId"), daemon.hostId),
      "upload",
    );
    const declaredSha = context.req.header("x-bb-artifact-sha256") ?? "";
    const declaredLength = Number(context.req.header("content-length") ?? "NaN");
    if (!/^[0-9a-f]{64}$/u.test(declaredSha)) {
      throw new ApiError(400, "invalid_request", "Missing archive digest");
    }
    if (
      !Number.isSafeInteger(declaredLength) ||
      declaredLength < 0 ||
      declaredLength > THREAD_MOVE_ARCHIVE_MAX_BYTES
    ) {
      throw new ApiError(400, "invalid_request", "Invalid archive length");
    }
    const body = context.req.raw.body;
    if (body === null) {
      throw new ApiError(400, "invalid_request", "Missing archive body");
    }

    await mkdir(dirname(slot.path), { recursive: true });
    const hash = createHash("sha256");
    let received = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.byteLength;
        if (received > declaredLength) {
          callback(new Error("Archive is longer than declared"));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(
        Readable.fromWeb(body as never),
        meter,
        createWriteStream(slot.path),
      );
    } catch (error) {
      await rm(slot.path, { force: true });
      throw new ApiError(
        400,
        "invalid_request",
        `Archive upload failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const sha256 = hash.digest("hex");
    if (received !== declaredLength || sha256 !== declaredSha) {
      await rm(slot.path, { force: true });
      throw new ApiError(400, "invalid_request", "Archive digest or length mismatch");
    }
    recordThreadMoveUpload(slot.moveId, { sha256, sizeBytes: received });
    return context.body(null, 204);
  });

  app.get("/thread-moves/:moveId/archive", async (context) => {
    const daemon = getAuthenticatedDaemon(context);
    const slot = requireSlot(
      resolveThreadMoveDownload(context.req.param("moveId"), daemon.hostId),
      "download",
    );
    const stats = await stat(slot.path).catch(() => null);
    if (stats === null || !stats.isFile()) {
      throw new ApiError(404, "thread_move_not_found", "No active move has this archive");
    }
    const body = Readable.toWeb(
      createReadStream(slot.path),
    ) as ReadableStream<Uint8Array>;
    return new Response(body, {
      status: 200,
      headers: {
        "cache-control": "no-store",
        "content-length": String(stats.size),
        "content-type": "application/x-tar",
        "x-bb-artifact-sha256": slot.sha256 ?? "",
      },
    });
  });
}
