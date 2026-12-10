/** Kiro account switching (#17). Every test builds its own Kiro database under a
 * temp dir; nothing here opens the real Kiro database or runs the real kiro-cli. */
import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync, chmodSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { KiroStore, kiroDbPath, accessExpiry, loginMethod, type KiroLogin } from "../src/kiro/store.js";
import { KiroVault, kiroVaultHome, type KiroIdentity } from "../src/kiro/vault.js";
import { kiroAdd, kiroSwap, kiroToggleTarget, type KiroDeps } from "../src/kiro/accounts.js";
import { cliWhoami, parseKiroChatPids, parseWhoami } from "../src/kiro/cli-probe.js";
import { runKiro } from "../src/kiro/command.js";

const execFileP = promisify(execFile);
const TMP = realpathSync(tmpdir());

function social(tag: string, provider = "github", expires = "2030-01-01T00:00:00Z"): string {
  return JSON.stringify({
    access_token: `fake-access-${tag}`,
    refresh_token: `fake-refresh-${tag}`,
    expires_at: expires,
    provider,
    profile_arn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/FAKE",
  });
}
const PROFILE = JSON.stringify({ arn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/FAKE", profile_name: "fake" });

interface Env {
  dir: string;
  db: string;
  store: KiroStore;
  vault: KiroVault;
  who: { id: KiroIdentity | Error };
  deps: KiroDeps;
}

/** a temp home with a database shaped like kiro-cli 3.x's */
function setup(seed: Record<string, string> = { "kirocli:social:token": social("a") }): Env {
  const dir = mkdtempSync(join(TMP, "macsub-kiro-"));
  const db = join(dir, "Library", "Application Support", "kiro-cli", "data.sqlite3");
  assert.ok(db.startsWith(TMP), "test database must live under the temp dir");
  mkdirSync(join(db, ".."), { recursive: true });
  const d = new DatabaseSync(db);
  d.exec(`CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT);
          CREATE TABLE state (key TEXT PRIMARY KEY, value BLOB);
          CREATE TABLE conversations (key TEXT PRIMARY KEY, value TEXT);`);
  const ins = d.prepare("INSERT INTO auth_kv VALUES (?, ?)");
  for (const [k, v] of Object.entries(seed)) ins.run(k, v);
  ins.run("kirocli:auth:last-forced-refresh-at", "12345");
  d.prepare("INSERT INTO state VALUES (?, ?)").run("api.codewhisperer.profile", PROFILE);
  d.prepare("INSERT INTO state VALUES (?, ?)").run("some.other.setting", "keep-me");
  d.prepare("INSERT INTO conversations VALUES (?, ?)").run("/work", "history");
  d.close();
  const store = new KiroStore(db);
  const vault = new KiroVault(join(dir, ".macsub", "kiro"));
  const who: { id: KiroIdentity | Error } = { id: { email: "a@example.com", provider: "Github" } };
  const deps: KiroDeps = {
    store,
    vault,
    whoami: async () => {
      if (who.id instanceof Error) throw who.id;
      return who.id;
    },
    detectSessions: async () => [],
    recheckMs: 0,
    sleep: async () => {},
  };
  return { dir, db, store, vault, who, deps };
}

function rows(db: string, table: string): Record<string, unknown> {
  const d = new DatabaseSync(db, { readOnly: true });
  const out: Record<string, unknown> = {};
  for (const r of d.prepare(`SELECT key, value FROM ${table}`).all() as Array<{ key: string; value: unknown }>) out[r.key] = r.value;
  d.close();
  return out;
}

function setLive(db: string, auth: Record<string, string>): void {
  const d = new DatabaseSync(db);
  d.exec("DELETE FROM auth_kv WHERE key LIKE 'kirocli:social:%' OR key LIKE 'kirocli:odic:%' OR key LIKE 'kirocli:external-idp:%'");
  const ins = d.prepare("INSERT INTO auth_kv VALUES (?, ?)");
  for (const [k, v] of Object.entries(auth)) ins.run(k, v);
  d.close();
}

/** vault alpha (social/github a@) and beta (odic b@), alpha live */
async function twoAccounts(e: Env): Promise<void> {
  await kiroAdd(e.deps, "alpha");
  setLive(e.db, { "kirocli:odic:token": social("b", "", "2030-01-01T00:00:00Z"), "kirocli:odic:device-registration": '{"client_id":"fake"}' });
  e.who.id = { email: "b@example.com", provider: "BuilderId" };
  await kiroAdd(e.deps, "beta");
  // back to alpha as the live login, as if swapped earlier
  setLive(e.db, { "kirocli:social:token": social("a") });
  await e.vault.setActive("alpha");
  e.who.id = { email: "a@example.com", provider: "Github" };
}

test("kiro paths: default database path comes from HOME; MACSUB_KIRO_DB overrides it", () => {
  assert.equal(kiroDbPath({ HOME: "/h" }, "darwin"), "/h/Library/Application Support/kiro-cli/data.sqlite3");
  assert.equal(kiroDbPath({ HOME: "/h" }, "linux"), "/h/.local/share/kiro-cli/data.sqlite3");
  assert.equal(kiroDbPath({ HOME: "/h", XDG_DATA_HOME: "/x" }, "linux"), "/x/kiro-cli/data.sqlite3");
  assert.equal(kiroDbPath({ HOME: "/h", MACSUB_KIRO_DB: "/stub.sqlite3" }, "darwin"), "/stub.sqlite3");
  assert.equal(kiroVaultHome({ HOME: "/h" }), "/h/.macsub/kiro");
  assert.equal(kiroVaultHome({ HOME: "/h", MACSUB_HOME: "/m" }), "/m/kiro");
});

test("kiro add: vaults only the account rows plus the profile, 0600, and marks it active", async () => {
  const e = setup();
  const { record, warnings } = await kiroAdd(e.deps, "alpha");
  assert.deepEqual(warnings, []);
  assert.deepEqual(Object.keys(record.login.auth), ["kirocli:social:token"]);
  assert.deepEqual(record.login.profile, { type: "text", value: PROFILE });
  assert.deepEqual(record.identity, { email: "a@example.com", provider: "Github" });
  assert.equal(await e.vault.activeAccount(), "alpha");
  const file = join(e.dir, ".macsub", "kiro", "accounts", "alpha.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(e.dir, ".macsub", "kiro")).mode & 0o777, 0o700);
  assert.equal(loginMethod(record.login), "social/github");
  assert.equal(accessExpiry(record.login), Date.parse("2030-01-01T00:00:00Z"));
});

test("kiro add: no live login is an error naming kiro-cli login", async () => {
  const e = setup({});
  await assert.rejects(kiroAdd(e.deps, "x"), /kiro-cli login/);
});

test("kiro add: whoami failing still vaults, with a warning", async () => {
  const e = setup();
  e.who.id = new Error("kiro-cli whoami failed: offline");
  const { record, warnings } = await kiroAdd(e.deps, "alpha");
  assert.equal(record.identity, null);
  assert.match(warnings[0]!, /without an email/);
});

test("kiro swap: installs the target's rows, drops the other method's rows, leaves everything else alone", async () => {
  const e = setup();
  await twoAccounts(e);
  const r = await kiroSwap(e.deps, "beta");
  assert.equal(r.from, "alpha");
  assert.equal(r.to, "beta");
  assert.equal(r.savedLiveAs, "alpha");
  const auth = rows(e.db, "auth_kv");
  assert.equal(auth["kirocli:social:token"], undefined, "alpha's social row must be gone");
  assert.equal(auth["kirocli:odic:token"], social("b", "", "2030-01-01T00:00:00Z"));
  assert.equal(auth["kirocli:odic:device-registration"], '{"client_id":"fake"}');
  assert.equal(auth["kirocli:auth:last-forced-refresh-at"], "12345", "non-account auth rows untouched");
  const state = rows(e.db, "state");
  assert.equal(state["some.other.setting"], "keep-me");
  assert.equal(state["api.codewhisperer.profile"], PROFILE);
  assert.deepEqual(rows(e.db, "conversations"), { "/work": "history" });
  assert.equal(await e.vault.activeAccount(), "beta");
});

test("kiro swap: the outgoing account is re-vaulted from the live rows (Kiro rotated its token)", async () => {
  const e = setup();
  await twoAccounts(e);
  setLive(e.db, { "kirocli:social:token": social("a-rotated") });
  await kiroSwap(e.deps, "beta");
  const alpha = await e.vault.get("alpha");
  assert.equal(alpha!.login.auth["kirocli:social:token"], social("a-rotated"));
  // and swapping back installs the rotated token, not the stale one
  e.who.id = { email: "b@example.com", provider: "BuilderId" };
  await kiroSwap(e.deps, "alpha");
  assert.equal(rows(e.db, "auth_kv")["kirocli:social:token"], social("a-rotated"));
});

test("kiro swap: a login made outside macsub stops the swap and changes nothing", async () => {
  const e = setup();
  await twoAccounts(e);
  setLive(e.db, { "kirocli:social:token": social("stranger", "google") });
  e.who.id = { email: "c@example.com", provider: "Google" };
  const before = rows(e.db, "auth_kv");
  const alphaBefore = await e.vault.get("alpha");
  await assert.rejects(kiroSwap(e.deps, "beta"), /c@example\.com via Google\) is not vaulted/);
  assert.deepEqual(rows(e.db, "auth_kv"), before);
  assert.deepEqual(await e.vault.get("alpha"), alphaBefore);
  assert.equal(await e.vault.activeAccount(), "alpha");
});

test("kiro swap: --discard-live swaps without saving an unmatched live login", async () => {
  const e = setup();
  await twoAccounts(e);
  setLive(e.db, { "kirocli:social:token": social("stranger", "google") });
  e.who.id = { email: "c@example.com", provider: "Google" };
  const r = await kiroSwap(e.deps, "beta", { discardLive: true });
  assert.equal(r.savedLiveAs, null);
  assert.match(r.warnings[0]!, /not saved/);
  assert.equal(rows(e.db, "auth_kv")["kirocli:odic:token"], social("b", "", "2030-01-01T00:00:00Z"));
  assert.equal((await e.vault.get("alpha"))!.login.auth["kirocli:social:token"], social("a"));
});

test("kiro swap: a live login that belongs to another vaulted account is saved under that one", async () => {
  const e = setup();
  await twoAccounts(e);
  await kiroAdd(e.deps, "gamma"); // gamma = c@
  e.who.id = { email: "c@example.com", provider: "Google" };
  setLive(e.db, { "kirocli:social:token": social("c", "google") });
  // gamma's identity was recorded as a@ above; fix it to c@ for this case
  const g = (await e.vault.get("gamma"))!;
  await e.vault.save({ ...g, identity: { email: "c@example.com", provider: "Google" }, login: { auth: { "kirocli:social:token": social("c-old", "google") }, profile: null } });
  await e.vault.setActive("alpha"); // the vault still thinks alpha is live
  const r = await kiroSwap(e.deps, "beta");
  assert.equal(r.savedLiveAs, "gamma");
  assert.equal((await e.vault.get("gamma"))!.login.auth["kirocli:social:token"], social("c", "google"));
  assert.equal((await e.vault.get("alpha"))!.login.auth["kirocli:social:token"], social("a"));
});

test("kiro swap: whoami failing with changed rows refuses, naming --discard-live", async () => {
  const e = setup();
  await twoAccounts(e);
  setLive(e.db, { "kirocli:social:token": social("a-rotated") });
  e.who.id = new Error("kiro-cli whoami failed: offline");
  await assert.rejects(kiroSwap(e.deps, "beta"), /--discard-live/);
  assert.equal(rows(e.db, "auth_kv")["kirocli:social:token"], social("a-rotated"));
});

test("kiro swap: unchanged live rows match their record without calling whoami", async () => {
  const e = setup();
  await twoAccounts(e);
  e.who.id = new Error("must not be called");
  const r = await kiroSwap(e.deps, "beta");
  assert.equal(r.savedLiveAs, "alpha");
});

test("kiro swap: swapping to the live account only refreshes its vault copy", async () => {
  const e = setup();
  await twoAccounts(e);
  setLive(e.db, { "kirocli:social:token": social("a-rotated") });
  const r = await kiroSwap(e.deps, "alpha");
  assert.equal(r.alreadyActive, true);
  assert.equal((await e.vault.get("alpha"))!.login.auth["kirocli:social:token"], social("a-rotated"));
});

test("kiro swap: Kiro writing the old login back mid-swap is redone once, and twice is an error", async () => {
  const e = setup();
  await twoAccounts(e);
  let writeBacks = 1;
  e.deps.sleep = async () => {
    if (writeBacks-- > 0) setLive(e.db, { "kirocli:social:token": social("a-refreshed") });
  };
  await kiroSwap(e.deps, "beta");
  assert.equal(rows(e.db, "auth_kv")["kirocli:odic:token"], social("b", "", "2030-01-01T00:00:00Z"));
  assert.equal((await e.vault.get("alpha"))!.login.auth["kirocli:social:token"], social("a-refreshed"), "the write-back is vaulted, not lost");

  const e2 = setup();
  await twoAccounts(e2);
  e2.deps.sleep = async () => setLive(e2.db, { "kirocli:social:token": social("a-again") });
  await assert.rejects(kiroSwap(e2.deps, "beta"), /rewrote its login twice/);
});

test("kiro swap: reports running sessions and when their token expires", async () => {
  const e = setup();
  await twoAccounts(e);
  setLive(e.db, { "kirocli:social:token": social("a", "github", "2030-06-01T12:00:00Z") });
  e.deps.detectSessions = async () => [111, 222];
  const r = await kiroSwap(e.deps, "beta");
  assert.deepEqual(r.runningSessions, [111, 222]);
  assert.equal(r.runningMoveBy, Date.parse("2030-06-01T12:00:00Z"));
});

test("kiro swap: unknown account and bare-swap toggle", async () => {
  const e = setup();
  await assert.rejects(kiroToggleTarget(e.vault), /kiro add/);
  await twoAccounts(e);
  await assert.rejects(kiroSwap(e.deps, "nope"), /no vaulted Kiro account named "nope"/);
  assert.equal(await kiroToggleTarget(e.vault), "beta");
  await e.vault.setActive("beta");
  assert.equal(await kiroToggleTarget(e.vault), "alpha");
});

test("kiro store: a blob profile round-trips byte for byte", async () => {
  const e = setup();
  const d = new DatabaseSync(e.db);
  d.prepare("UPDATE state SET value = ? WHERE key = 'api.codewhisperer.profile'").run(Buffer.from([0, 1, 2, 255]));
  d.close();
  const login = (await e.store.read())!;
  assert.equal(login.profile!.type, "blob");
  await e.store.write({ ...login, profile: login.profile });
  const v = rows(e.db, "state")["api.codewhisperer.profile"] as Uint8Array;
  assert.deepEqual([...v], [0, 1, 2, 255]);
});

test("kiro store: refuses non-account keys and a missing database", async () => {
  const e = setup();
  const bad: KiroLogin = { auth: { "kirocli:auth:last-forced-refresh-at": "1" }, profile: null };
  await assert.rejects(e.store.write(bad), /non-account Kiro key/);
  await assert.rejects(new KiroStore(join(e.dir, "missing.sqlite3")).write(bad), /no Kiro database/);
  assert.equal(await new KiroStore(join(e.dir, "missing.sqlite3")).read(), null);
});

test("kiro rm clears the active pointer; vault list ignores non-Kiro files", async () => {
  const e = setup();
  await kiroAdd(e.deps, "alpha");
  writeFileSync(join(e.dir, ".macsub", "kiro", "accounts", "junk.json"), '{"name":"x"}');
  assert.deepEqual((await e.vault.list()).map((r) => r.name), ["alpha"]);
  await e.vault.remove("alpha");
  assert.equal(await e.vault.activeAccount(), null);
  await assert.rejects(e.vault.remove("alpha"), /no vaulted Kiro account/);
});

test("kiro probes: whoami JSON parsing and kiro-cli chat process matching", () => {
  assert.deepEqual(parseWhoami('{"accountType":"x","provider":"Github","email":"a@example.com"}\n'), {
    email: "a@example.com",
    provider: "Github",
    accountType: "x",
  });
  assert.throws(() => parseWhoami("Not logged in"), /not logged in/);
  const ps = [
    "  101 /Users/u/.local/bin/kiro-cli chat",
    "  102 kiro-cli chat --resume",
    "  103 kiro-cli --verbose chat",
    "  104 kiro-cli whoami",
    "  105 /bin/zsh -c grep kiro-cli chat-ish",
    "  106 vim notes-about-kiro-cli-chat.md",
  ].join("\n");
  assert.deepEqual(parseKiroChatPids(ps, 999), [101, 102, 103]);
});

test("kiro probes: whoami runs the configured binary with KIRO_API_KEY removed and no secrets in argv", async () => {
  const dir = mkdtempSync(join(TMP, "macsub-kiro-bin-"));
  const bin = join(dir, "kiro-cli");
  writeFileSync(
    bin,
    `#!/bin/sh\nprintf '{"email":"%s","provider":"%s","accountType":"%s"}' "\${KIRO_API_KEY:-none}" "$*" x\n`,
  );
  chmodSync(bin, 0o755);
  const id = await cliWhoami({ PATH: process.env.PATH, MACSUB_KIRO_CLI: bin, KIRO_API_KEY: "secret" })();
  assert.equal(id.email, "none", "KIRO_API_KEY must not reach kiro-cli");
  assert.equal(id.provider, "whoami --format json");
});

test("kiro CLI end to end on a stub home: add, ls, swap, current", async () => {
  const e = setup();
  const binDir = mkdtempSync(join(TMP, "macsub-kiro-bin-"));
  const bin = join(binDir, "kiro-cli");
  const whoFile = join(binDir, "who.json");
  writeFileSync(bin, `#!/bin/sh\ncat "${whoFile}"\n`);
  chmodSync(bin, 0o755);
  const env = { ...process.env, HOME: e.dir, MACSUB_HOME: join(e.dir, ".macsub"), MACSUB_KIRO_DB: e.db, MACSUB_KIRO_CLI: bin };
  delete (env as Record<string, string | undefined>).KIRO_API_KEY;
  const run = async (...args: string[]) => {
    try {
      const { stdout } = await execFileP(process.execPath, ["--import", "tsx", "src/cli.ts", "kiro", ...args], { env, encoding: "utf8" });
      return { code: 0, out: stdout };
    } catch (err) {
      const x = err as { code: number; stdout: string };
      return { code: x.code, out: x.stdout };
    }
  };
  writeFileSync(whoFile, '{"email":"a@example.com","provider":"Github","accountType":"x"}');
  let r = await run("add", "alpha");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /vaulted Kiro account "alpha" \(a@example\.com, social\/github\)/);
  setLive(e.db, { "kirocli:odic:token": social("b", "") });
  writeFileSync(whoFile, '{"email":"b@example.com","provider":"BuilderId","accountType":"x"}');
  r = await run("add", "beta");
  assert.equal(r.code, 0, r.out);
  r = await run("ls");
  assert.match(r.out, /alpha\s+a@example\.com\s+social\/github/);
  assert.match(r.out, /beta \*\s+b@example\.com\s+odic/);
  r = await run("swap");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Kiro: beta → alpha \(live login saved as "beta"\)/);
  assert.equal(rows(e.db, "auth_kv")["kirocli:social:token"], social("a"));
  writeFileSync(whoFile, '{"email":"a@example.com","provider":"Github","accountType":"x"}');
  r = await run("current");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /active Kiro account: alpha/);
  assert.match(r.out, /kiro-cli login: a@example\.com via Github/);
  assert.doesNotMatch(r.out + readFileSync(join(e.dir, ".macsub", "kiro", "config.json"), "utf8"), /fake-access|fake-refresh/, "no tokens printed");
  r = await run("bogus");
  assert.equal(r.code, 1);
});

test("runKiro help exits 0 and names the running-session behaviour", async () => {
  const e = setup();
  const orig = console.log;
  let out = "";
  console.log = (s: string) => (out += s + "\n");
  try {
    assert.equal(await runKiro(["--help"], e.deps), 0);
  } finally {
    console.log = orig;
  }
  assert.match(out, /next token refresh/);
});
