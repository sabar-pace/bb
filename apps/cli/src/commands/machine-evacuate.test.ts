import { describe, expect, it } from "vitest";
import {
  mapPath,
  parsePathMapping,
  planEvacuation,
  runEvacuation,
  type EvacuationStep,
  type EvacuationThread,
} from "./machine-evacuate.js";

describe("parsePathMapping", () => {
  it("parses OLD=NEW and drops trailing slashes", () => {
    expect(parsePathMapping("/Users/me/dev/=/home/me/dev")).toEqual({
      from: "/Users/me/dev",
      to: "/home/me/dev",
    });
  });

  it("refuses relative or missing folders", () => {
    expect(() => parsePathMapping("dev=/home/me/dev")).toThrow(/absolute/u);
    expect(() => parsePathMapping("/Users/me/dev")).toThrow(/OLD=NEW/u);
  });
});

describe("mapPath", () => {
  const mappings = [
    { from: "/Users/me", to: "/home/me" },
    { from: "/Users/me/dev", to: "/srv/dev" },
  ];

  it("uses the longest mapping that covers the path", () => {
    expect(mapPath("/Users/me/dev/monorepo", mappings)).toBe("/srv/dev/monorepo");
    expect(mapPath("/Users/me/notes", mappings)).toBe("/home/me/notes");
    expect(mapPath("/Users/me/dev", mappings)).toBe("/srv/dev");
  });

  it("matches whole folder names only and keeps uncovered paths", () => {
    expect(mapPath("/Users/meg/dev", mappings)).toBe("/Users/meg/dev");
    expect(mapPath("/opt/repo", mappings)).toBe("/opt/repo");
  });
});

describe("planEvacuation", () => {
  const thread = (
    threadId: string,
    path: string | null,
    environmentId: string | null = path === null ? null : `env_${path}`,
  ): EvacuationThread => ({ threadId, title: null, environmentId, path });

  it("fills each target folder once and syncs later threads into it", () => {
    const plan = planEvacuation(
      [
        thread("thr_a", "/Users/me/dev/monorepo"),
        thread("thr_b", "/Users/me/dev/monorepo"),
        thread("thr_c", "/Users/me/dev/agent-state"),
      ],
      { mappings: [{ from: "/Users/me", to: "/home/me" }], replace: false },
    );
    expect(plan.steps.map((step) => [step.threadId, step.toPath, step.replace])).toEqual([
      ["thr_a", "/home/me/dev/monorepo", false],
      ["thr_b", "/home/me/dev/monorepo", true],
      ["thr_c", "/home/me/dev/agent-state", false],
    ]);
    expect(plan.skipped).toEqual([]);
  });

  it("syncs every folder when asked to replace, and skips threads without one", () => {
    const plan = planEvacuation([thread("thr_a", "/repo"), thread("thr_b", null)], {
      mappings: [],
      replace: true,
    });
    expect(plan.steps).toEqual([
      { threadId: "thr_a", title: null, fromPath: "/repo", toPath: "/repo", replace: true },
    ]);
    expect(plan.skipped.map((skip) => skip.threadId)).toEqual(["thr_b"]);
  });
});

describe("runEvacuation", () => {
  const step = (threadId: string, toPath: string): EvacuationStep => ({
    threadId,
    title: null,
    fromPath: toPath,
    toPath,
    replace: false,
  });
  const done = { fileCount: 1, sizeBytes: 1, sessionMoved: true };

  it("syncs into a shared folder only after a move of this run filled it", async () => {
    const calls: [string, boolean][] = [];
    const { moved, failed } = await runEvacuation(
      [step("thr_a", "/repo"), step("thr_b", "/repo"), step("thr_c", "/repo")],
      {
        replace: false,
        move: async (s) => {
          calls.push([s.threadId, s.replace]);
          if (s.threadId === "thr_a") throw new Error("/repo already has files.");
          return done;
        },
      },
    );
    // thr_a failed, so /repo still holds someone else's files: thr_b must not
    // replace them. thr_b filled it, so thr_c syncs.
    expect(calls).toEqual([
      ["thr_a", false],
      ["thr_b", false],
      ["thr_c", true],
    ]);
    expect(moved.map((m) => m.threadId)).toEqual(["thr_b", "thr_c"]);
    expect(failed).toMatchObject([
      { threadId: "thr_a", code: null, message: "/repo already has files." },
    ]);
  });

  it("syncs every move when asked to replace", async () => {
    const replaced: boolean[] = [];
    await runEvacuation([step("thr_a", "/a"), step("thr_b", "/b")], {
      replace: true,
      move: async (s) => {
        replaced.push(s.replace);
        return done;
      },
    });
    expect(replaced).toEqual([true, true]);
  });
});
