import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { VERSION } from "../../src/version.js";

const root = resolve(import.meta.dirname, "../..");
const cli = join(root, "dist/cli.js");

let tmp: string;

const run = (args: string[], env: Record<string, string> = {}) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((res, rej) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: root,
      env: { ...process.env, ...cleanEnv(), ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", rej);
    child.on("close", (code) => res({ code, stdout, stderr }));
  });

/** Neutralise the developer's own VTF_* settings so tests are hermetic. */
const cleanEnv = (): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const k of Object.keys(process.env)) if (k.startsWith("VTF_")) out[k] = "";
  return out;
};

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "vtf-cli-"));
  await new Promise<void>((res, rej) => {
    const b = spawn("npm", ["run", "build"], {
      cwd: root,
      stdio: "ignore",
      // npm is a .cmd shim on Windows, which needs a shell to run.
      shell: process.platform === "win32",
    });
    b.on("error", rej);
    b.on("close", (c) => (c === 0 ? res() : rej(new Error(`build failed (${c})`))));
  });
}, 120_000);

afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

describe("CLI smoke", () => {
  it("--version prints the package version", async () => {
    const r = await run(["--version"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(VERSION);
  });

  it("--help prints usage", async () => {
    const r = await run(["--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Usage:");
    expect(r.stdout).toContain("doctor");
    expect(r.stdout).toContain("transcribe <url>");
  });

  it("unknown command exits 2", async () => {
    const r = await run(["bogus"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Unknown command "bogus"');
  });

  it("doctor reports a missing yt-dlp gracefully and exits 0", async () => {
    const r = await run(["doctor"], {
      VTF_CACHE_DIR: join(tmp, "cache"),
      VTF_YTDLP_PATH: join(tmp, "does-not-exist"),
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Speech-to-text providers:");
    expect(r.stdout).toMatch(/yt-dlp : ✘/);
    expect(r.stdout).toContain(join(tmp, "cache"));
  });

  it("serves MCP over stdio without polluting stdout", async () => {
    const stderrChunks: string[] = [];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cli],
      cwd: root,
      env: {
        ...(Object.fromEntries(
          Object.entries(process.env).filter(([k, v]) => v !== undefined && !k.startsWith("VTF_")),
        ) as Record<string, string>),
        VTF_CACHE_DIR: join(tmp, "cache"),
        VTF_YTDLP_PATH: join(tmp, "does-not-exist"),
      },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (d) => stderrChunks.push(String(d)));
    const errors: unknown[] = [];
    transport.onerror = (e) => errors.push(e);
    const client = new Client({ name: "smoke", version: "0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "list_transcription_providers",
        "transcribe_video",
      ]);
      const r = await client.callTool({ name: "list_transcription_providers", arguments: {} });
      const text = (r.content as Array<{ text: string }>)[0]?.text ?? "";
      expect(JSON.parse(text).providers.length).toBeGreaterThan(0);
      expect(errors).toEqual([]);
      expect(stderrChunks.join("")).toContain("MCP server ready");
    } finally {
      await client.close();
    }
  }, 30_000);
});
