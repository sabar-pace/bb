import path from "node:path";
import type { ProjectSource, ThreadListEntry } from "@bb/domain";

export interface ProjectWithSources {
  readonly id: string;
  readonly name: string;
  readonly sources: readonly ProjectSource[];
}

export interface FolderProject {
  readonly projectId: string;
  readonly projectName: string;
  readonly sourcePath: string;
}

function isSameOrInside(folder: string, root: string): boolean {
  const relative = path.relative(root, folder);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

export function findProjectForFolder(args: {
  projects: readonly ProjectWithSources[];
  hostId: string;
  folder: string;
}): FolderProject | null {
  const folder = path.resolve(args.folder);
  let best: FolderProject | null = null;
  for (const project of args.projects) {
    for (const source of project.sources) {
      if (source.type !== "local_path" || source.hostId !== args.hostId) {
        continue;
      }
      const root = path.resolve(source.path);
      if (!isSameOrInside(folder, root)) continue;
      if (best === null || root.length > best.sourcePath.length) {
        best = {
          projectId: project.id,
          projectName: project.name,
          sourcePath: root,
        };
      }
    }
  }
  return best;
}

export function threadsInFolder(args: {
  threads: readonly ThreadListEntry[];
  hostId: string;
  folder: string;
}): ThreadListEntry[] {
  const folder = path.resolve(args.folder);
  return args.threads
    .filter(
      (thread) =>
        thread.environmentHostId === args.hostId &&
        thread.environmentPath !== null &&
        path.resolve(thread.environmentPath) === folder,
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
}
