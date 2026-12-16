/** Audit fixes for the Codex and Kiro account paths (#43 to #47). Every test
 * builds its own temp CODEX_HOME / Kiro database and vault, with made-up
 * accounts and fake tokens; nothing reads real state, runs real processes or
 * calls the network. */
import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexStore, codexHome } from "../src/codex/store.js";
import { CodexVault, codexVaultHome } from "../src/codex/vault.js";
import { codexAdd, codexSwap, type CodexDeps } from "../src/codex/accounts.js";
import * as codexSessions from "../src/codex/sessions.js";
import { runCodex } from "../src/codex/command.js";
import { KiroStore } from "../src/kiro/store.js";
import { KiroVault, type KiroIdentity } from "../src/kiro/vault.js";
import { kiroAdd, kiroSwap, type KiroDeps } from "../src/kiro/accounts.js";
import { runKiro } from "../src/kiro/command.js";

// node:sqlite needs Node 22.13+; package.json allows older 22.x for the Claude commands
const sqlite = await import("node:sqlite").catch(() => null);
const dbTest = sqlite ? test : test.skip;

const TMP = realpathSync(tmpdir());
const NOW = Date.parse("2030-01-10T12:00:00Z");
const DAY = 86_400_000;

/** run fn with console.log captured; returns its result and the output */
async function capture<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
  const orig = console.log;
  let out = "";
  console.log = (s: string) => (out += s + "\n");
  try {
    return { result: await fn(), out };
  } finally {
    console.log = orig;
  }
}

/* --------------------------------------------------------------- codex */

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (c: Record<string, unknown>) => `${b64url({ alg: "none" })}.${b64url(c)}.sig`;
interface Acct {
  email: string;
  accountId: string;
}
const CA: Acct = { email: "user-a@example.com", accountId: "acct-a" };
const CB: Acct = { email: "user-b@example.com", accountId: "acct-b" };

function authFor(acct: Acct, tag: string, exp = NOW + 5 * DAY): Record<string, unknown> {
  const ac = { chatgpt_account_id: acct.accountId, chatgpt_plan_type: "plus" };
  return {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt({ email: acct.email, "https://api.openai.com/auth": ac }),
      access_token: jwt({ exp: Math.floor(exp / 1000), tag, "https://api.openai.com/auth": ac }),
      refresh_token: `fake-refresh-${tag}`,
      account_id: acct.accountId,
    },
  };
}

function codexSetup() {
  const root = mkdtempSync(join(TMP, "macsub-audit-codex-"));
  const cx = join(root, "codex-home");
  mkdirSync(cx);
  const env = { HOME: root, MACSUB_HOME: join(root, "macsub"), CODEX_HOME: cx } as NodeJS.ProcessEnv;
  return { root, env, authFile: join(cx, "auth.json") };
}
const putLive = (f: string, a: unknown) => writeFileSync(f, JSON.stringify(a, null, 2), { mode: 0o600 });
const liveRt = (f: string) => (JSON.parse(readFileSync(f, "utf8")).tokens as { refresh_token: string }).refresh_token;
const recRt = (r: { auth: unknown } | null) => ((r?.auth as { tokens?: { refresh_token?: string } } | undefined)?.tokens?.refresh_token);

function codexDeps(s: ReturnType<typeof codexSetup>, over: Partial<CodexDeps> = {}): CodexDeps {
  return {
    store: new CodexStore(codexHome(s.env)),
    vault: new CodexVault(codexVaultHome(s.env)),
    fetch: async () => ({ ok: false, status: 500, text: async () => "no network" }),
    detectSessions: async () => [],
    now: () => NOW,
    sleep: async () => {},
    recheckMs: 0,
    ...over,
  };
}

test("#43 swap to a second name of the live account keeps the live (newest) tokens", async () => {
  const s = codexSetup();
  try {
    const d = codexDeps(s);
    putLive(s.authFile, authFor(CA, "a1"));
    await codexAdd(d, "work");
    await codexAdd(d, "work2"); // warned, allowed; active = work2
    putLive(s.authFile, authFor(CA, "a2")); // Codex rotated: a1 is spent server-side
    const r = await codexSwap(d, "work");
    assert.equal(liveRt(s.authFile), "fake-refresh-a2", "auth.json must keep the newest (unspent) refresh token");
    assert.equal(recRt(await d.vault.get("work")), "fake-refresh-a2", "the target name gets the live tokens");
    assert.equal(recRt(await d.vault.get("work2")), "fake-refresh-a2", "the outgoing name keeps the live tokens too");
    assert.equal(await d.vault.activeAccount(), "work");
    assert.equal(r.alreadyActive, true);
    assert.equal(r.to, "work");
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test("#43 swap to a twin name also keeps the live tokens when the live login is an exact saved copy", async () => {
  const s = codexSetup();
  try {
    const d = codexDeps(s);
    putLive(s.authFile, authFor(CA, "a1"));
    await codexAdd(d, "work");
    await codexAdd(d, "work2");
    putLive(s.authFile, authFor(CA, "a2"));
    await codexAdd(d, "work"); // work holds a2 exactly; work2 still holds the spent a1
    const r = await codexSwap(d, "work2");
    assert.equal(liveRt(s.authFile), "fake-refresh-a2", "auth.json must keep the newest (unspent) refresh token");
    assert.equal(recRt(await d.vault.get("work2")), "fake-refresh-a2", "the target name gets the live tokens");
    assert.equal(await d.vault.activeAccount(), "work2");
    assert.equal(r.alreadyActive, true);
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test("#43 control: swap to a different account still installs it", async () => {
  const s = codexSetup();
  try {
    const d = codexDeps(s);
    putLive(s.authFile, authFor(CB, "b1"));
    await codexAdd(d, "beta");
    putLive(s.authFile, authFor(CA, "a1"));
    await codexAdd(d, "work");
    await codexAdd(d, "work2");
    putLive(s.authFile, authFor(CA, "a2"));
    const r = await codexSwap(d, "beta");
    assert.equal(liveRt(s.authFile), "fake-refresh-b1");
    assert.equal(recRt(await d.vault.get("work2")), "fake-refresh-a2", "the active name saved the outgoing login");
    assert.equal(r.alreadyActive, false);
    assert.equal(r.from, "work2");
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test("#43 swapping away from twin names saves the live tokens into both, so a later swap back is not stale", async () => {
  const s = codexSetup();
  try {
    const d = codexDeps(s);
    putLive(s.authFile, authFor(CB, "b1"));
    await codexAdd(d, "beta");
    putLive(s.authFile, authFor(CA, "a1"));
    await codexAdd(d, "work");
    await codexAdd(d, "work2"); // active = work2
    putLive(s.authFile, authFor(CA, "a2")); // Codex rotated: a1 is spent
    await codexSwap(d, "beta");
    assert.equal(recRt(await d.vault.get("work")), "fake-refresh-a2", "the twin name gets the outgoing live tokens too");
    await codexSwap(d, "work");
    assert.equal(liveRt(s.authFile), "fake-refresh-a2", "swapping back installs the newest tokens, not the spent copy");
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test("#44 codex logout --discard-live clears an API-key login", async () => {
  const s = codexSetup();
  try {
    const d = codexDeps(s);
    putLive(s.authFile, { auth_mode: "apikey", OPENAI_API_KEY: "sk-fake" });
    let msg = "";
    await capture(async () => {
      try {
        await runCodex(["logout"], d);
      } catch (e) {
        msg = (e as Error).message;
      }
    });
    assert.match(msg, /--discard-live/, "plain logout refuses and points at --discard-live");
    assert.ok(existsSync(s.authFile), "plain logout leaves the file");
    const { result, out } = await capture(() => runCodex(["logout", "--discard-live"], d));
    assert.equal(existsSync(s.authFile), false, "logout --discard-live removes auth.json");
    assert.match(out, /not saved \(--discard-live\)/);
    assert.doesNotMatch(out, /nothing to clear/);
    assert.equal(result, 2, "a discarded login is a warning");
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test("#44 codex logout --discard-live clears an unsaved ChatGPT login; the saved one is untouched", async () => {
  const s = codexSetup();
  try {
    const d = codexDeps(s);
    putLive(s.authFile, authFor(CB, "b1"));
    await codexAdd(d, "beta");
    putLive(s.authFile, authFor(CA, "a1")); // signed in outside macsub, not saved
    await assert.rejects(capture(() => runCodex(["logout"], d)), /--discard-live/);
    const { result } = await capture(() => runCodex(["logout", "--discard-live"], d));
    assert.equal(existsSync(s.authFile), false);
    assert.equal(recRt(await d.vault.get("beta")), "fake-refresh-b1");
    assert.equal(await d.vault.get("a"), null);
    assert.equal(result, 2);
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

const APP_PS = [
  "  6020 /opt/codex/packages/app-server-daemon/releases/0.178.0/bin/codex app-server daemon pid-update-loop",
  " 92709 /opt/codex/packages/app-server-daemon/releases/0.178.0/bin/codex app-server --listen unix://",
  " 71559 /usr/local/bin/codex exec --skip-git-repo-check --ephemeral",
  " 71560 /usr/local/bin/codex --model x",
  " 71561 node /usr/local/lib/node_modules/@openai/codex/bin/codex.js app-server",
  "   300 vim app-server.md",
].join("\n");

test("#45 ps detection keeps codex app-server processes out of the sessions to resume", () => {
  assert.deepEqual(codexSessions.parseCodexPids(APP_PS, 1), [71559, 71560], "only interactive/exec codex processes are sessions");
  const appServers = (codexSessions as Record<string, unknown>)["parseCodexAppServerPids"] as ((ps: string, self: number) => number[]) | undefined;
  assert.equal(typeof appServers, "function", "app-server processes are classified separately");
  assert.deepEqual(appServers!(APP_PS, 1), [6020, 92709, 71561]);
});

test("#45 swap lists app servers with restart-the-app advice, not codex resume", async () => {
  const s = codexSetup();
  try {
    const d = codexDeps(s, { detectSessions: async () => [71560] });
    (d as unknown as Record<string, unknown>)["detectAppServers"] = async () => [92709];
    putLive(s.authFile, authFor(CB, "b1"));
    await codexAdd(d, "beta");
    putLive(s.authFile, authFor(CA, "a1"));
    await codexAdd(d, "alpha");
    const { result, out } = await capture(() => runCodex(["swap", "beta"], d));
    assert.equal(result, 0);
    assert.match(out, /pid 71560\b.*codex resume/, "the real session still gets codex resume advice");
    assert.doesNotMatch(out, /92709.*codex resume/);
    assert.match(out, /92709.*restart the Codex app or IDE extension/);
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- kiro */

const social = (tag: string, provider = "github") =>
  JSON.stringify({ access_token: `fake-access-${tag}`, refresh_token: `fake-refresh-${tag}`, expires_at: "2030-01-01T00:00:00Z", provider });
const KA: KiroIdentity = { email: "a@example.com", provider: "Github" };
const KB: KiroIdentity = { email: "b@example.com", provider: "Google" };

function kiroSetup() {
  const dir = mkdtempSync(join(TMP, "macsub-audit-kiro-"));
  const db = join(dir, "data.sqlite3");
  const d = new sqlite!.DatabaseSync(db);
  d.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE state (key TEXT PRIMARY KEY, value BLOB);");
  d.prepare("INSERT INTO auth_kv VALUES (?, ?)").run("kirocli:social:token", social("a"));
  d.close();
  const who: { id: KiroIdentity | Error } = { id: KA };
  const deps: KiroDeps = {
    store: new KiroStore(db),
    vault: new KiroVault(join(dir, "vault")),
    whoami: async () => {
      if (who.id instanceof Error) throw who.id;
      return who.id;
    },
    detectSessions: async () => [],
    recheckMs: 0,
    sleep: async () => {},
  };
  return { dir, db, deps, who };
}
function setLive(db: string, key: string, v: string) {
  const d = new sqlite!.DatabaseSync(db);
  d.exec("DELETE FROM auth_kv WHERE key LIKE 'kirocli:%'");
  d.prepare("INSERT INTO auth_kv VALUES (?, ?)").run(key, v);
  d.close();
}

dbTest("#46 re-adding an unchanged login while whoami fails keeps the saved email", async () => {
  const e = kiroSetup();
  try {
    await kiroAdd(e.deps, "alpha");
    e.who.id = new Error("kiro-cli whoami failed: timeout");
    const { warnings } = await kiroAdd(e.deps, "alpha"); // same rows, no --force
    assert.equal((await e.deps.vault.get("alpha"))!.identity?.email, "a@example.com", "the known email survives the re-add");
    assert.doesNotMatch(warnings.join("\n"), /saved without an email/);
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});

dbTest("#46 after a failed-whoami re-add and a token refresh, swap away still works", async () => {
  const e = kiroSetup();
  try {
    await kiroAdd(e.deps, "alpha");
    setLive(e.db, "kirocli:social:token", social("b", "google"));
    e.who.id = KB;
    await kiroAdd(e.deps, "beta");
    setLive(e.db, "kirocli:social:token", social("a"));
    await e.deps.vault.setActive("alpha");
    e.who.id = new Error("kiro-cli whoami failed: timeout");
    await kiroAdd(e.deps, "alpha");
    setLive(e.db, "kirocli:social:token", social("a-refreshed")); // Kiro rotates alpha's token
    e.who.id = KA;
    const r = await kiroSwap(e.deps, "beta");
    assert.equal(r.to, "beta");
    assert.match((await e.deps.vault.get("alpha"))!.login.auth["kirocli:social:token"] ?? "", /a-refreshed/, "alpha saved its newest token");
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});

dbTest("#47 kiro current flags a live login it can't match to an active account saved without an email", async () => {
  const e = kiroSetup();
  try {
    e.who.id = new Error("x");
    await kiroAdd(e.deps, "alpha"); // saved with identity null
    setLive(e.db, "kirocli:social:token", social("b", "google")); // someone ran kiro-cli login as b
    e.who.id = KB;
    const { result, out } = await capture(() => runKiro(["current"], e.deps));
    assert.equal(result, 2, "current must not exit 0 when it can't confirm the live login");
    assert.match(out, /can't confirm the live login is "alpha"/);
    assert.match(out, /macsub kiro add alpha --force/);
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});
