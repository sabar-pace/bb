import { z } from "zod";

// Moving a thread to another machine: the source machine packs the thread's
// working tree (and, for Claude Code, its session transcript) and uploads the
// archive to the server; the target machine downloads it and unpacks it.

const moveIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u);
const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/u);
// Claude Code session ids are UUIDs; accept any safe file-name token.
const claudeSessionIdSchema = z.string().regex(/^[A-Za-z0-9-]{1,128}$/u);

export const threadMoveCommandSchemas = {
  "thread_move.pack": z
    .object({
      type: z.literal("thread_move.pack"),
      moveId: moveIdSchema,
      workspacePath: z.string().min(1),
      claudeSessionId: claudeSessionIdSchema.nullable(),
      uploadPath: z.string().min(1),
    })
    .strict(),
  "thread_move.unpack": z
    .object({
      type: z.literal("thread_move.unpack"),
      moveId: moveIdSchema,
      targetPath: z.string().min(1),
      replace: z.boolean(),
      claudeSessionId: claudeSessionIdSchema.nullable(),
      archive: z
        .object({
          downloadPath: z.string().min(1),
          sha256: sha256HexSchema,
          sizeBytes: z.number().int().nonnegative(),
        })
        .strict(),
    })
    .strict(),
} as const;

export const threadMoveResultSchemas = {
  "thread_move.pack": z
    .object({
      sha256: sha256HexSchema,
      sizeBytes: z.number().int().nonnegative(),
      fileCount: z.number().int().nonnegative(),
      claudeSessionIncluded: z.boolean(),
    })
    .strict(),
  "thread_move.unpack": z
    .object({
      fileCount: z.number().int().nonnegative(),
      removedCount: z.number().int().nonnegative(),
      claudeSessionRestored: z.boolean(),
    })
    .strict(),
} as const;

export type ThreadMovePackResult = z.infer<
  (typeof threadMoveResultSchemas)["thread_move.pack"]
>;
export type ThreadMoveUnpackResult = z.infer<
  (typeof threadMoveResultSchemas)["thread_move.unpack"]
>;

/** Archive member prefix for the working tree. */
export const THREAD_MOVE_WORKSPACE_PREFIX = "workspace";
/** Archive member prefix for the Claude Code session files. */
export const THREAD_MOVE_CLAUDE_PREFIX = "claude-session";
/** Largest archive a move carries. */
export const THREAD_MOVE_ARCHIVE_MAX_BYTES = 8 * 1024 * 1024 * 1024;
/** Unpack error code: the target folder has files and the move did not ask to replace them. */
export const THREAD_MOVE_TARGET_NOT_EMPTY = "thread_move_target_not_empty";
