/** `statusline` runs on every prompt redraw: it must load only what it renders
 *  with. V8 coverage lists every module the process loaded. */
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const ROOT = join(import.meta.dirname, "..");

async function fixture(markerAgeMs: number) {
  const dir = await mkdtemp(join(tmpdir(), "macsub-load-"));
  const home = join(dir, "vault");
  await mkdir(join(home, "accounts"), { recursive: true });
  for (const name of ["alpha", "beta"]) await writeFile(join(home, "accounts", `${name}.json`), JSON.stringify({ name }));
  await writeFile(join(home, "config.json"), JSON.stringify({ activeAccount: "alpha", watch: { leaveAt: 91 } }));
  const now = Date.now();
  const snap = (pct: number) => ({ fetchedAt: now - 20 * 60_000, scoped: [], weekly: { pct, resetsAt: now + 3 * 86_400_000 } });
  await writeFile(join(home, "usage.json"), JSON.stringify({ alpha: snap(92), beta: snap(10) }));
  const marker = join(home, ".usage-refresh");
  await writeFile(marker, "");
  await utimes(marker, new Date(now - markerAgeMs), new Date(now - markerAgeMs));
  return { dir, home, env: { ...process.env, HOME: dir, MACSUB_HOME: home, CLAUDE_CONFIG_DIR: join(dir, "claude"), NO_COLOR: "1" } };
}

const statusline = (env: NodeJS.ProcessEnv, preload: string[] = []) =>
  execFileP(process.execPath, ["--import", "tsx", ...preload, "src/cli.ts", "statusline"], { cwd: ROOT, env, encoding: "utf8" });

test("statusline loads only its own modules", async (t) => {
  const f = await fixture(0); // fresh marker: no refresher starts
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  const coverage = join(f.dir, "coverage");
  const { stdout } = await statusline({ ...f.env, NODE_V8_COVERAGE: coverage });
  assert.equal(stdout, "7d alpha* 92% · beta 10% → beta"); // leaveAt 91 is honoured

  const src = pathToFileURL(join(ROOT, "src")).href + "/";
  const loaded = new Set<string>();
  for (const file of await readdir(coverage)) {
    const report = JSON.parse(await readFile(join(coverage, file), "utf8")) as { result: { url: string }[] };
    for (const { url } of report.result) if (url.startsWith(src)) loaded.add(url.slice(src.length).split("?")[0]!);
  }
  assert.deepEqual([...loaded].sort(), [
    "cli.ts",
    "paths.ts",
    "statusline-command.ts",
    "swap/locks.ts",
    "usage/cache.ts",
    "usage/format.ts",
    "usage/limits.ts",
    "usage/rank.ts",
    "usage/statusline.ts",
    "vault/store.ts",
    "watch-config.ts",
  ]);
});

test("a module that fails to load prints nothing on stdout", async (t) => {
  const f = await fixture(0);
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  const preload = join(f.dir, "break-load.mjs");
  await writeFile(
    join(f.dir, "break-hook.mjs"),
    `export async function load(url, context, next) {
  if (url.endsWith("/usage/rank.ts")) throw new Error("broken install");
  return next(url, context);
}
`,
  );
  await writeFile(preload, `import { register } from "node:module";\nregister("./break-hook.mjs", import.meta.url);\n`);
  await assert.rejects(statusline(f.env, ["--import", pathToFileURL(preload).href]), (e: { code: number; stdout: string; stderr: string }) => {
    assert.equal(e.code, 1);
    assert.equal(e.stdout, "");
    assert.match(e.stderr, /broken install/);
    return true;
  });
});

test("statusline starts the refresher through the same entry file", async (t) => {
  const f = await fixture(60 * 60_000);
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  // record the spawn instead of running it: a real refresher reads the live login
  const record = join(f.dir, "spawned.json");
  const preload = join(f.dir, "record-spawn.mjs");
  await writeFile(
    preload,
    `import cp from "node:child_process";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const real = cp.spawn;
cp.spawn = function (cmd, args, opts) {
  if (!args?.includes("--refresh-cache")) return real.call(this, cmd, args, opts);
  writeFileSync(${JSON.stringify(record)}, JSON.stringify(args));
  return { on() {}, unref() {} };
};
syncBuiltinESMExports();
`,
  );
  await statusline(f.env, ["--import", pathToFileURL(preload).href]);
  assert.deepEqual(JSON.parse(await readFile(record, "utf8")), [join(ROOT, "src", "cli.ts"), "usage", "--refresh-cache"]);
});
