import { strict as assert } from "node:assert";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createVault, readVaultConfig, updateVaultConfig } from "../src/vault/store.js";
import { renameAccount } from "../src/vault/rename.js";
import { acquireDirLock } from "../src/swap/locks.js";
import { limitsFileFor, readLimits, recordLimit, recordSwap } from "../src/usage/limits.js";
import { readUsageCache } from "../src/usage/collect.js";
import { readWatchConfig, updateWatchConfig } from "../src/watch.js";
import type { AccountRecord } from "../src/types.js";

function rec(name: string, email = `${name}@example.com`): AccountRecord {
  return {
    name,
    credential: {
      claudeAiOauth: {
        accessToken: `fake-access-${email}`,
        refreshToken: `fake-refresh-${email}`,
        expiresAt: 1_900_000_000_000,
        refreshTokenExpiresAt: 1_950_000_000_000,
      },
    },
    oauthAccount: { emailAddress: email, accountUuid: `u-${email}`, organizationUuid: `o-${email}` },
    savedAt: 1,
  };
}

async function tmpHome(t: { after(fn: () => Promise<void>): void }, tag: string): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), `macsub-audit-vault-${tag}-`));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

const sleep = (ms: number) => new Promise<"timer">((r) => setTimeout(() => r("timer"), ms));

// ---- #21: names that slugify or case-fold to the same file ----

test("#21 save of 'work 1' is refused while 'work-1' holds that file", async (t) => {
  const v = createVault({ home: await tmpHome(t, "slug") });
  await v.save(rec("work-1", "one@example.com"));
  await assert.rejects(v.save(rec("work 1", "two@example.com")), /already/);
  const kept = await v.get("work-1");
  assert.equal(kept?.oauthAccount.emailAddress, "one@example.com", "work-1 was overwritten");
});

test("#21 save of 'Work' is refused while 'work' exists (case-insensitive file systems)", async (t) => {
  const v = createVault({ home: await tmpHome(t, "case") });
  await v.save(rec("work", "one@example.com"));
  await assert.rejects(v.save(rec("Work", "two@example.com")), /already/);
  assert.deepEqual((await v.list()).map((r) => [r.name, r.oauthAccount.emailAddress]), [["work", "one@example.com"]]);
});

test("#21 rename onto a name whose file holds another account is refused, nothing lost", async (t) => {
  const v = createVault({ home: await tmpHome(t, "ren") });
  await v.save(rec("a", "a@example.com"));
  await v.save(rec("b-c", "keep@example.com"));
  await v.setActive("a");
  await assert.rejects(renameAccount(v, "a", "b c"), /already exists/);
  assert.deepEqual(
    (await v.list()).map((r) => [r.name, r.oauthAccount.emailAddress]),
    [["a", "a@example.com"], ["b-c", "keep@example.com"]],
  );
  assert.equal(await v.activeAccount(), "a");
});

test("#21 control: saving the same name again updates the record", async (t) => {
  const v = createVault({ home: await tmpHome(t, "upd") });
  await v.save(rec("work", "one@example.com"));
  await v.save(rec("work", "two@example.com"));
  assert.deepEqual((await v.list()).map((r) => [r.name, r.oauthAccount.emailAddress]), [["work", "two@example.com"]]);
});

test("#21 control: renaming an account to a case or slug variant of its own name works", async (t) => {
  const v = createVault({ home: await tmpHome(t, "self") });
  await v.save(rec("work", "one@example.com"));
  await v.setActive("work");
  await renameAccount(v, "work", "Work");
  await renameAccount(v, "Work", "Work 1");
  await renameAccount(v, "Work 1", "Work-1");
  assert.deepEqual((await v.list()).map((r) => [r.name, r.oauthAccount.emailAddress]), [["Work-1", "one@example.com"]]);
  assert.equal(await v.activeAccount(), "Work-1");
});

test("#21 control: case-sensitive file system with both 'Work' and 'work' vaulted, each still re-saves", async (t) => {
  const home = await tmpHome(t, "cs");
  const v = createVault({ home });
  await v.save(rec("work", "one@example.com"));
  const dir = join(home, "accounts");
  await writeFile(join(dir, "Work.json"), JSON.stringify(rec("Work", "two@example.com")));
  if ((await readdir(dir)).length < 2) {
    t.skip("case-insensitive file system: two case-variant files cannot exist");
    return;
  }
  await v.save(rec("work", "one-new@example.com"));
  await v.save(rec("Work", "two-new@example.com"));
  assert.deepEqual(
    (await v.list()).map((r) => [r.name, r.oauthAccount.emailAddress]).sort(),
    [["Work", "two-new@example.com"], ["work", "one-new@example.com"]],
  );
});

// ---- #22: ".tmp" substring filter ----

test("#22 an account whose name contains '.tmp' is listed and found", async (t) => {
  const v = createVault({ home: await tmpHome(t, "tmpname") });
  await v.save(rec("acme.tmpl"));
  assert.notEqual(await v.get("acme.tmpl"), null, "acme.tmpl vanished from the vault");
});

test("#22 control: a leftover atomic-write temp file is still skipped", async (t) => {
  const home = await tmpHome(t, "tmpfile");
  const v = createVault({ home });
  await v.save(rec("a"));
  const leftover = join(home, "accounts", `.a.json.tmp-${process.pid}-00000000-0000-4000-8000-000000000000`);
  await writeFile(leftover, JSON.stringify(rec("ghost")));
  assert.ok((await readdir(join(home, "accounts"))).length === 2);
  assert.deepEqual((await v.list()).map((r) => r.name), ["a"]);
});

// ---- #23: config.json read-modify-write without a lock ----

test("#23 updateVaultConfig waits for the config lock and keeps a locked writer's change", async (t) => {
  const home = await tmpHome(t, "cfg");
  await updateVaultConfig({ swapMode: "toggle" }, home);
  // Another writer holds the lock and has read config.json (read-modify-write in progress).
  const lock = await acquireDirLock(join(home, ".config.lock"), { staleMs: 60_000 });
  const before = await readVaultConfig(home);
  const p = updateVaultConfig({ activeAccount: "b" }, home);
  let settled = false;
  void p.then(() => (settled = true), () => (settled = true));
  await sleep(300);
  const settledWhileLocked = settled;
  // The other writer finishes from its earlier read, then releases.
  await writeFile(join(home, "config.json"), JSON.stringify({ ...before, watch: { lastSwapAt: 5 } }, null, 2) + "\n");
  await lock.release();
  await p;
  const cfg = await readVaultConfig(home);
  assert.equal(settledWhileLocked, false, "updateVaultConfig wrote while another writer held the config lock");
  assert.equal(cfg.activeAccount, "b", "activeAccount lost");
  assert.deepEqual(cfg.watch, { lastSwapAt: 5 }, "watch lost");
  assert.equal(cfg.swapMode, "toggle");
});

test("#23 two watch writers that change different watch keys both keep their change", async (t) => {
  const home = await tmpHome(t, "watchcfg");
  const env = { HOME: home, MACSUB_HOME: home };
  await updateWatchConfig({ everyMs: 600_000 }, env);
  // Writer 1 (e.g. `watch start`) holds the lock and is mid read-modify-write.
  const lock = await acquireDirLock(join(home, ".config.lock"), { staleMs: 60_000 });
  const before = await readVaultConfig(home);
  // Writer 2 (a watcher tick) starts now.
  const p = updateWatchConfig({ lastSwapAt: 5 }, env);
  await sleep(300);
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ ...before, watch: { ...(before.watch as object), enabled: true } }, null, 2) + "\n",
  );
  await lock.release();
  await p;
  assert.deepEqual(await readWatchConfig(env), { everyMs: 600_000, enabled: true, lastSwapAt: 5 });
});

// ---- #26: removing the active account ----

test("#26 removing the active account clears the active pointer", async (t) => {
  const v = createVault({ home: await tmpHome(t, "rm") });
  await v.save(rec("a"));
  await v.save(rec("b"));
  await v.setActive("a");
  await v.remove("a");
  assert.equal(await v.activeAccount(), null);
});

test("#26 control: removing another account keeps the active pointer", async (t) => {
  const v = createVault({ home: await tmpHome(t, "rm2") });
  await v.save(rec("a"));
  await v.save(rec("b"));
  await v.setActive("a");
  await v.remove("b");
  assert.equal(await v.activeAccount(), "a");
});

// ---- #39: rename leaves limits.json and usage.json under the old name ----

test("#39 rename moves the recorded limit, last swap and cached usage to the new name", async (t) => {
  const home = await tmpHome(t, "r39");
  const v = createVault({ home });
  await v.save(rec("alpha"));
  await v.save(rec("beta"));
  await v.setActive("alpha");
  const cacheFile = join(home, "usage.json");
  const limitsFile = limitsFileFor(cacheFile);
  const NOW = Date.now();
  const H = 3_600_000;
  const alphaSnap = { fetchedAt: NOW, weekly: { pct: 40, resetsAt: NOW + 30 * H }, scoped: [{ label: "Opus", pct: 100, resetsAt: NOW + 48 * H }] };
  const betaSnap = { fetchedAt: NOW, weekly: { pct: 0, resetsAt: NOW + 160 * H }, scoped: [] };
  // a stale entry under the new name must not survive
  await writeFile(cacheFile, JSON.stringify({ alpha: alphaSnap, beta: betaSnap, work: betaSnap }));
  await recordSwap(limitsFile, "beta", "alpha", NOW - 10 * 60_000);
  await recordLimit(limitsFile, "alpha", { alpha: alphaSnap } as never, NOW);

  await renameAccount(v, "alpha", "work", { usageCacheFile: cacheFile });

  const [lim, cache] = await Promise.all([readLimits(limitsFile), readUsageCache(cacheFile)]);
  assert.deepEqual(Object.keys(lim.until), ["work"], "limits.json still keyed by the old name");
  assert.equal(lim.until.work, NOW + 48 * H);
  assert.deepEqual(lim.lastSwap, { from: "beta", to: "work", at: NOW - 10 * 60_000 });
  assert.deepEqual(Object.keys(cache).sort(), ["beta", "work"], "usage.json still keyed by the old name");
  assert.deepEqual(cache.work, alphaSnap);
});

test("#39 control: rename without usage files present still works and creates none", async (t) => {
  const home = await tmpHome(t, "r39b");
  const v = createVault({ home });
  await v.save(rec("alpha"));
  await renameAccount(v, "alpha", "work", { usageCacheFile: join(home, "usage.json") });
  assert.equal((await v.get("work"))?.name, "work");
  const files = (await readdir(home)).filter((f) => f !== "accounts" && f !== "config.json");
  assert.deepEqual(files, []);
});
