// #55: doctor and the login agent name the CDP browser from $CDP_BROWSER_APP,
// never a hard-coded Chrome. Every run points CDP_BASE at a fake /json/version
// server, so discovery stops there and no real browser is ever touched.
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { runLoginAgent } from "../src/cdp/agent.js";
import { ENV_OVERRIDE_VARS } from "../src/util/envwarn.js";
import { deferredCallback } from "./helpers.js";

const execFileP = promisify(execFile);
const ROOT = join(import.meta.dirname, "..");
const CLI = join(ROOT, "src", "cli.ts");

/** A fake DevTools endpoint: answers /json/version like a Chromium browser. */
async function fakeEndpoint(t: TestContext): Promise<string> {
  const server: Server = createServer((req, res) => {
    if (req.url === "/json/version") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ Browser: "Chrome/156.0.0.0", webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/x" }));
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("no port");
  return `http://127.0.0.1:${addr.port}`;
}

async function doctor(t: TestContext, extra: Record<string, string>) {
  const home = await mkdtemp(join(tmpdir(), "macsub-doctor-cdp-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env: Record<string, string> = { HOME: home, PATH: process.env.PATH ?? "", ...extra };
  for (const v of ENV_OVERRIDE_VARS) delete env[v];
  try {
    const { stdout } = await execFileP(process.execPath, ["--import", "tsx", CLI, "doctor"], { cwd: ROOT, env, timeout: 30_000 });
    return stdout;
  } catch (e) {
    return (e as { stdout?: string }).stdout ?? "";
  }
}

test("doctor: names the browser in CDP_BROWSER_APP, not Chrome (#55)", async (t) => {
  const base = await fakeEndpoint(t);
  const out = await doctor(t, { CDP_BASE: base, CDP_BROWSER_APP: "Vivaldi" });
  assert.match(out, new RegExp(`CDP browser \\(Vivaldi\\) debug endpoint: ${base.replace(/[.]/g, "\\.")} \\(browser agent ready\\)`));
  assert.doesNotMatch(out, /Chrome debug endpoint/);
});

test("doctor: says 'CDP browser' when CDP_BROWSER_APP is unset (#55)", async (t) => {
  const base = await fakeEndpoint(t);
  const out = await doctor(t, { CDP_BASE: base });
  assert.match(out, /CDP browser debug endpoint: http:\/\/127\.0\.0\.1:\d+ \(browser agent ready\)/);
  assert.doesNotMatch(out, /Chrome/);
});

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const AUTH_URL = "https://platform.claude.com/oauth/authorize?response_type=code";

test("login agent: no-endpoint detail names CDP_BROWSER_APP and a set CDP_BASE (#55)", async () => {
  const { handle } = deferredCallback();
  const res = await withEnv({ CDP_BROWSER_APP: "Vivaldi", CDP_BASE: "http://127.0.0.1:9333" }, () =>
    runLoginAgent(AUTH_URL, { email: "me@example.com", timeoutMs: 4000, pollMs: 1 }, {
      discoverBase: async () => null,
      startCallbackListener: () => handle,
    }),
  );
  assert.equal(res.success, false);
  assert.equal(res.stage, "no-chrome");
  assert.equal(
    res.detail,
    "no CDP browser (Vivaldi) DevTools endpoint (CDP_BASE http://127.0.0.1:9333 not answering; probed 127.0.0.1:9222,9223,9224)",
  );
});
