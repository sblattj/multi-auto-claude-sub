/** Audit fixes for the swap seat: #24 (placeholder re-vault), #25 (stale lock
 *  break race), #27 (gmail Team/Enterprise orgs are not personal). */
import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireDirLock, LockTimeoutError } from "../src/swap/locks.js";
import { moveKey, movesToApprove } from "../src/swap/moves.js";
import { swap } from "../src/swap/swap.js";
// the mutable CommonJS view of fs/promises; syncBuiltinESMExports() pushes
// patches into the ESM bindings src/swap/locks.ts imports
const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
import type { AccountRecord, ActiveState, CredentialBlob, OauthAccount, Vault } from "../src/types.js";

function blob(tag: string): CredentialBlob {
  return {
    claudeAiOauth: {
      accessToken: `sk-ant-fake-access-${tag}`,
      refreshToken: `sk-ant-fake-refresh-${tag}`,
      expiresAt: 1_900_000_000_000,
      refreshTokenExpiresAt: 1_950_000_000_000,
      scopes: ["user:inference"],
    },
  };
}

function acc(email: string, extra: Partial<OauthAccount> = {}): OauthAccount {
  return { emailAddress: email, accountUuid: `uuid-${email}`, organizationUuid: `org-${email}`, ...extra };
}

function rec(name: string, oauthAccount: OauthAccount = acc(`${name}@example.com`), tag = name): AccountRecord {
  return { name, credential: blob(tag), oauthAccount, savedAt: 1_000 };
}

class FakeVault implements Vault {
  records = new Map<string, AccountRecord>();
  active: string | null = null;
  async list() { return [...this.records.values()]; }
  async get(n: string) { return this.records.get(n) ?? null; }
  async save(r: AccountRecord) { this.records.set(r.name, r); }
  async remove(n: string) { this.records.delete(n); }
  async activeAccount() { return this.active; }
  async setActive(n: string | null) { this.active = n; }
}

class FakeActive implements ActiveState {
  writes: CredentialBlob[] = [];
  constructor(public cred: CredentialBlob | null, public acct: OauthAccount | null) {}
  platform(): NodeJS.Platform { return "linux"; }
  async readCredential() { return this.cred; }
  async writeCredential(b: CredentialBlob) { this.writes.push(b); }
  async readOauthAccount() { return this.acct; }
  async mergeOauthAccount(a: OauthAccount) { this.acct = a; }
}

const noSessions = async (): Promise<string[]> => [];
const PLACEHOLDER: OauthAccount = { emailAddress: "(unknown)", accountUuid: "", organizationUuid: "" };

// ---------------------------------------------------------------- #24

test("#24 placeholder active record: a live login matching one other vaulted record is re-vaulted there", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "macsub-audit-swap-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const v = new FakeVault();
  v.records.set("a", rec("a", PLACEHOLDER));
  v.records.set("b", rec("b", acc("b@example.com"), "b-stale"));
  v.records.set("c", rec("c"));
  v.active = "a";
  const live = new FakeActive(blob("b-live"), acc("b@example.com"));
  const r = await swap(v, live, "c", { env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, "cc") }, detectSessions: noSessions });
  assert.match(r.outcome, /^swapped/);
  assert.deepEqual(v.records.get("a"), rec("a", PLACEHOLDER), "a's own tokens and placeholder identity are kept");
  assert.deepEqual(v.records.get("b")!.credential, blob("b-live"), "b's live tokens land in b");
  assert.ok(r.warnings.some((w) => /vaulted as "b"/.test(w)), r.warnings.join("; "));
  assert.equal(v.active, "c");
});

test("#24 placeholder active record: a live login nobody else holds still fills the placeholder (unchanged)", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "macsub-audit-swap-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const v = new FakeVault();
  v.records.set("a", rec("a", PLACEHOLDER));
  v.records.set("c", rec("c"));
  v.active = "a";
  const live = new FakeActive(blob("a-live"), acc("a@example.com"));
  const r = await swap(v, live, "c", { env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, "cc") }, detectSessions: noSessions });
  assert.equal(r.outcome, "swapped");
  assert.deepEqual(v.records.get("a")!.credential, blob("a-live"));
  assert.equal(v.records.get("a")!.oauthAccount.emailAddress, "a@example.com");
});

// ---------------------------------------------------------------- #25

test("#25 stale lock: a contender whose stale view is outdated does not break the lock another contender just took", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "macsub-audit-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const p = join(dir, "x.lock");
  await mkdir(p);
  const old = new Date(Date.now() - 120_000);
  await utimes(p, old, old);

  // Deterministic interleave: A stats the lock and sees it stale; before that
  // stat returns to A, B runs a whole acquire (B also sees it stale, breaks it
  // and takes it). A then goes on with its outdated stale view. From then on,
  // every fs call checks (synchronously) that B's lock is still at its path:
  // a contender must never remove or move a live lock, not even briefly.
  let b = null as Awaited<ReturnType<typeof acquireDirLock>> | null;
  let armed = true;
  const disturbed: string[] = [];
  const watch = (op: string): void => {
    if (b && !existsSync(join(p, ".macsub-owner"))) disturbed.push(op);
  };
  const real = { stat: fsp.stat, rm: fsp.rm, rename: fsp.rename, mkdir: fsp.mkdir };
  const patch = fsp as unknown as Record<keyof typeof real, unknown>;
  patch.stat = async (target: string, o?: never) => {
    watch(`stat ${target}`);
    const res = await real.stat(target, o);
    if (armed && String(target) === p) {
      armed = false;
      b = await acquireDirLock(p, { staleMs: 60_000, waitMs: 1_000, pollMs: 10 });
    }
    watch(`after stat ${target}`);
    return res;
  };
  patch.rm = async (target: string, o?: never) => { watch(`rm ${target}`); const r = await real.rm(target, o); watch(`after rm ${target}`); return r; };
  patch.rename = async (from: string, to: string) => { watch(`rename ${from}`); const r = await real.rename(from, to); watch(`after rename ${from}`); return r; };
  patch.mkdir = async (target: string, o?: never) => { watch(`mkdir ${target}`); const r = await real.mkdir(target, o); watch(`after mkdir ${target}`); return r; };
  syncBuiltinESMExports();
  let aErr: unknown = null;
  let a: Awaited<ReturnType<typeof acquireDirLock>> | null = null;
  try {
    a = await acquireDirLock(p, { staleMs: 60_000, waitMs: 300, pollMs: 10 });
  } catch (e) {
    aErr = e;
  } finally {
    Object.assign(patch, real);
    syncBuiltinESMExports();
  }
  assert.ok(b, "B took the lock while A held a stale view");
  const owner = await readFile(join(p, ".macsub-owner"), "utf8").catch(() => "(missing)");
  const aHeld = a !== null;
  if (a) await a.release();
  await b!.release();
  assert.equal(aHeld, false, "A must not hold the lock while B holds it");
  assert.deepEqual(disturbed, [], "B's live lock never left its path");
  assert.ok(aErr instanceof LockTimeoutError, `A waits on B's fresh lock, got ${String(aErr)}`);
  assert.equal(owner.trim(), b!.token, "B's lock dir and owner token are intact");
});

test("#25 stale lock: a genuinely stale lock is still broken and retaken, leaving no sibling litter", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "macsub-audit-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const p = join(dir, "x.lock");
  await mkdir(p);
  const old = new Date(Date.now() - 120_000);
  await utimes(p, old, old);
  const h = await acquireDirLock(p, { staleMs: 60_000, waitMs: 500, pollMs: 10 });
  assert.equal((await readFile(join(p, ".macsub-owner"), "utf8")).trim(), h.token);
  await h.release();
  assert.deepEqual(await readdir(dir), []);
});

// ---------------------------------------------------------------- #27

const P1: OauthAccount = {
  emailAddress: "first.fake@googlemail.com",
  accountUuid: "aaaaaaaa-0000-4000-8000-000000000001",
  organizationUuid: "aaaaaaaa-0000-4000-8000-0000000000a1",
  organizationType: "claude_max",
};
const P2: OauthAccount = {
  emailAddress: "second.fake@googlemail.com",
  accountUuid: "bbbbbbbb-0000-4000-8000-000000000002",
  organizationUuid: "bbbbbbbb-0000-4000-8000-0000000000b2",
  organizationType: "claude_max",
};
const TEAM: OauthAccount = {
  emailAddress: "first.fake@googlemail.com",
  accountUuid: "aaaaaaaa-0000-4000-8000-000000000001",
  organizationUuid: "eeeeeeee-0000-4000-8000-0000000000e5",
  organizationType: "claude_team",
};

test("#27 a gmail address in a Team org is not personal: no pre-approved move in either direction", () => {
  const recs = [rec("p1", P1), rec("team", TEAM)];
  assert.deepEqual(movesToApprove(recs, TEAM), [], "personal > team must keep the dialog");
  assert.deepEqual(movesToApprove(recs, P1), [], "team > personal must keep the dialog");
  const ent = { ...TEAM, organizationType: "claude_enterprise" };
  assert.deepEqual(movesToApprove([rec("p1", P1), rec("ent", ent)], ent), []);
  assert.deepEqual(movesToApprove([rec("p1", P1), rec("ent", ent)], P1), []);
});

test("#27 two personal gmail claude_max accounts are still approved both ways", () => {
  const recs = [rec("p1", P1), rec("p2", P2)];
  assert.deepEqual(movesToApprove(recs, P2), [moveKey(P1, P2)]);
  assert.deepEqual(movesToApprove(recs, P1), [moveKey(P2, P1)]);
  const pro = { ...P2, organizationType: "claude_pro" };
  const free = { ...P1, organizationType: "claude_free" };
  assert.deepEqual(movesToApprove([rec("f", free), rec("p", pro)], pro), [moveKey(free, pro)]);
});

test("#27 records without organizationType keep today's behavior (gmail pair approved)", () => {
  const { organizationType: _a, ...o1 } = P1;
  const { organizationType: _b, ...o2 } = P2;
  assert.deepEqual(movesToApprove([rec("o1", o1), rec("o2", o2)], o2), [moveKey(o1, o2)]);
  // mixed: an older record (no type) and a personal claude_max record
  assert.deepEqual(movesToApprove([rec("o1", o1), rec("p2", P2)], P2), [moveKey(o1, P2)]);
});
