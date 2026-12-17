import type { ProjectSource, ThreadListEntry } from "@bb/domain";
import { describe, expect, it } from "vitest";
import { findProjectForFolder, threadsInFolder } from "../src/folder-target.js";

function source(hostId: string, path: string): ProjectSource {
  return {
    id: `src_${path}`,
    projectId: "unused",
    isDefault: true,
    createdAt: 0,
    updatedAt: 0,
    type: "local_path",
    hostId,
    path,
  } as ProjectSource;
}

describe("findProjectForFolder", () => {
  const projects = [
    {
      id: "proj_mono",
      name: "monorepo",
      sources: [source("host_a", "/dev/monorepo")],
    },
    {
      id: "proj_web",
      name: "web",
      sources: [
        source("host_a", "/dev/monorepo/apps/web"),
        source("host_b", "/w"),
      ],
    },
  ];

  it("picks the deepest source that holds the folder", () => {
    expect(
      findProjectForFolder({
        projects,
        hostId: "host_a",
        folder: "/dev/monorepo/apps/web/src",
      }),
    ).toMatchObject({ projectId: "proj_web" });
    expect(
      findProjectForFolder({
        projects,
        hostId: "host_a",
        folder: "/dev/monorepo/apps/api",
      }),
    ).toMatchObject({ projectId: "proj_mono" });
  });

  it("ignores other machines' sources and sibling folders with a shared prefix", () => {
    expect(
      findProjectForFolder({
        projects,
        hostId: "host_b",
        folder: "/dev/monorepo",
      }),
    ).toBeNull();
    expect(
      findProjectForFolder({
        projects,
        hostId: "host_a",
        folder: "/dev/monorepo-old",
      }),
    ).toBeNull();
  });
});

describe("threadsInFolder", () => {
  function entry(
    id: string,
    hostId: string,
    path: string | null,
    updatedAt: number,
  ) {
    return {
      id,
      environmentHostId: hostId,
      environmentPath: path,
      updatedAt,
    } as ThreadListEntry;
  }

  it("keeps exact folder matches on this machine, newest first", () => {
    const threads = [
      entry("old", "host_a", "/dev/x", 1),
      entry("other-host", "host_b", "/dev/x", 5),
      entry("worktree", "host_a", "/dev/x-wt", 6),
      entry("no-env", "host_a", null, 7),
      entry("new", "host_a", "/dev/x/", 3),
    ];
    expect(
      threadsInFolder({ threads, hostId: "host_a", folder: "/dev/x" }).map(
        (t) => t.id,
      ),
    ).toEqual(["new", "old"]);
  });
});
