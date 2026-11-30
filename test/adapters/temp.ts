import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const dirs: string[] = [];

/** Create a temp dir that is removed after the current test file finishes. */
export const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "vtf-test-"));
  dirs.push(dir);
  return dir;
};

afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
