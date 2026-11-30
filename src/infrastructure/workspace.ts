import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Workspace, WorkspacePort } from "../ports/index.js";

/** Creates private temp dirs (`vtf-XXXXXX`) that are removed on dispose. */
export class TempWorkspace implements WorkspacePort {
  constructor(private readonly baseDir: string = tmpdir()) {}

  async create(): Promise<Workspace> {
    const dir = await mkdtemp(join(this.baseDir, "vtf-"));
    return {
      dir,
      dispose: () => rm(dir, { recursive: true, force: true }),
    };
  }
}
