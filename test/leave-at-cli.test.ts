import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const CLI = join(import.meta.dirname, "..", "src", "cli.ts");

// Scratch homes, and a PATH with no launchctl: nothing here can reach the real launchd agent.
async function run(t: test.TestContext, args: string[], watch: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "macsub-leave-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    HOME: dir,
    PATH: join(dir, "nobin"),
    MACSUB_HOME: join(dir, "m"),
    CLAUDE_CONFIG_DIR: join(dir, "cc"),
    MACSUB_LAUNCH_AGENTS_DIR: join(dir, "LaunchAgents"),
    CDP_BASE: "http://127.0.0.1:9",
  };
  await mkdir(env.MACSUB_HOME, { recursive: true });
  await writeFile(join(env.MACSUB_HOME, "config.json"), JSON.stringify({ watch }));
  try {
    const r = await execFileP(process.execPath, ["--import", "tsx", CLI, ...args], { env, cwd: join(import.meta.dirname, "..") });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

test("#56 watch status --json: the keys an outside coordinator reads (on, leaveVia, leaveAt)", async (t) => {
  const off = await run(t, ["watch", "status", "--json"]);
  assert.equal(off.code, 0, off.stderr);
  const a = JSON.parse(off.stdout) as Record<string, unknown>;
  assert.deepEqual([a.on, a.leaveVia, a.leaveAt], [false, "macsub", 98]);
  const on = await run(t, ["watch", "status", "--json"], { enabled: true, leaveVia: "fleet", leaveAt: 99 });
  const b = JSON.parse(on.stdout) as Record<string, unknown>;
  assert.deepEqual([b.on, b.leaveVia, b.leaveAt], [true, "fleet", 99]);
});

test("#56 watch start rejects a bad --leave-at, --leave-via or --leave-hook before touching anything", async (t) => {
  for (const args of [["--leave-at", "90"], ["--leave-at", "x"], ["--leave-via", "both"], ["--leave-hook", "relative/hook"]]) {
    const r = await run(t, ["watch", "start", ...args]);
    assert.notEqual(r.code, 0, args.join(" "));
    assert.match(r.stderr + r.stdout, /--leave-(at|via|hook)/, args.join(" "));
  }
});
