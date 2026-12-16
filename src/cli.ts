#!/usr/bin/env node
/** macsub — multi-auto-claude-sub CLI. Node ≥22, zero runtime deps. */
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { AccountRecord, ActiveState, Vault } from "./types.js";
import { pathsFor } from "./paths.js";
import { createVault, readVaultConfig, updateVaultConfig, type SwapMode } from "./vault/store.js";
import { createActiveState } from "./vault/credentials.js";
import { buildAddedRecord } from "./vault/add.js";
import { swap } from "./swap/swap.js";
import { detectLiveSessions } from "./swap/sessions.js";
import { assess } from "./oauth/health.js";
import { OAuthClient } from "./oauth/client.js";
import { ensureHealthy, refreshAccount } from "./pipeline.js";
import { discoverBase } from "./cdp/connection.js";
import { log } from "./util/log.js";
import { envOverrideWarnings, envOverrides } from "./util/envwarn.js";
import { describeError, systemCaStatus, trustSystemCAs, TLS_TRUST_HINT } from "./util/net.js";
import { TOKEN_URL } from "./oauth/client.js";
import { USAGE_URL } from "./usage/usage.js";
import { collectUsage, readUsageCache, type AccountUsage } from "./usage/collect.js";
import { pickBest, rankAccounts, type Ranked } from "./usage/rank.js";
import { explainPick, fmtAge, fmtDetails, fmtReset, fmtWindow } from "./usage/format.js";
import { autoBest, DEFAULT_AUTO_TIMEOUT_MS, type AutoResult } from "./auto.js";
import { isPlanLimit, limitsFileFor, readLimits, recordSwap } from "./usage/limits.js";
import { needsRefresh, renderStatusline, spawnBackgroundRefresh } from "./usage/statusline.js";
import { parseDuration, resolveLoginTimeoutMs } from "./util/duration.js";
import { packageVersion } from "./version.js";
import type { LivePolicy as LivePolicyName } from "./watch.js";

function fmtMinutes(ms: number): string {
  return ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : `${Math.round(ms / 60_000)}m`;
}

const execFileP = promisify(execFile);

const HELP = `macsub — switch between multiple Claude Code subscription accounts, with auto-login on swap

Usage:
  macsub add <name> [--session-key <sk-ant-…>]   vault the CURRENT Claude Code login under <name>
  macsub ls                                      list vaulted accounts: token expiry + usage
  macsub usage [--json]                          weekly usage for every account, and which one
                                                 is best to use right now
  macsub current                                 show the active account + live login email
                                                  (warns when env vars override auth)
  macsub swap [name]     (alias: use)            switch accounts; with no name: the mode's pick
  macsub swap --best     (alias: best)           switch to the best account by usage (see below)
  macsub swap --toggle                           with exactly two accounts, switch to the other one
  macsub mode [toggle|best]                      show or set what a bare \`macsub swap\` does
                                                 (default toggle)
  macsub best --auto [--max-age 5m] [--timeout 4s] [--live approved|defer|always]
                                                 unattended best swap for a \`claude\` launcher:
                                                 silent unless it swaps, never opens a browser;
                                                 with other sessions running, follows --live
                                                 (default: the watcher's setting, else approved)
  macsub on-limit                                Claude Code StopFailure hook (rate_limit):
                                                 swap to the best account and notify
  macsub watch start [--every 10m] [--live approved|defer|always] [--min-dwell 30m] [--dry-run]
                                                 start a background watcher (launchd agent) that moves
                                                 to the best account without waiting for a limit
  macsub watch stop                              stop it and remove the agent (the off switch;
                                                 MACSUB_WATCH=off also skips every run)
  macsub watch status [--lines 10]               is it on, its settings, its last decisions
  macsub watch run [--dry-run]                   one check now (what the agent runs)
  macsub statusline                              status-line segment from cached usage (no network)
  macsub rm <name>                               remove an account from the vault
  macsub rename <old> <new>                      rename a vaulted account
  macsub refresh [name]                          refresh tokens (L1) for account (default: active)
  macsub login <name> [--store-password] [--timeout 10m] [--force-browser] [--no-install]
                                                 force re-login: saved web session, then browser agent
                                                 (--force-browser: skip the saved session; fresh
                                                 cookie-less browser context, profile untouched)
                                                 (--no-install: save the new login in the vault only;
                                                 the live login and active account stay as they are)
                                                 (browser wait: --timeout, else $MACSUB_LOGIN_TIMEOUT,
                                                 else 3m; at least 10m once an email code is asked for)
  macsub kiro add|ls|current|swap|rm            Kiro CLI accounts: vault and swap them the same way
                                                 (macsub kiro --help)
  macsub codex add|ls|current|health|usage|swap|rm
                                                 Codex CLI (ChatGPT) accounts: vault, check, rank and
                                                 swap them (macsub codex --help)
  macsub --version                               print the installed macsub version
  macsub doctor                                  check config paths, keychain, locks, Chrome debug port,
                                                  env overrides

Exit codes: 0 ok · 2 warnings only · 1 failure

Best account: weekly allowance is use-it-or-lose-it, so the pick is the usable account
whose week resets SOONEST. Within 24h of that reset it is used UP: macsub stays until it hits
a limit. Earlier than that, macsub leaves once under 5% is left.
E.g. A 97% used, resets in 10h vs B 0% used, resets in 7d → A until it is at its limit, then B.
A 97% used, resets in 3d vs B 0% used, resets in 7d → B.
Otherwise a usable account is only left for one whose week resets 6h+ sooner. Either way the
other account needs 10%+ of its week left.
A week not started yet counts as 7d away.

Watcher and running sessions: a swap makes running Claude Code sessions stop at their next
request on "This session belongs to another account". So while any session runs, the
watcher waits (--live defer), or swaps only once every account's move to the target was
approved with "Continue, and don't ask again" in Claude Code (--live approved, the default),
or swaps anyway (--live always; leaving an account that is only nearly spent still needs the
approval). Log: ~/.macsub/auto.log

Auto-login ladder: valid token → refresh token → saved claude.ai web session (headless)
→ CDP browser agent in a background tab (needs Chrome with --remote-debugging-port; see
macsub doctor). Password autofill only when stored via: macsub login <name> --store-password`;

function usage(msg?: string): never {
  if (msg) log.err(msg);
  console.log(HELP);
  process.exit(1);
}

function fmtExpiry(ms: number | undefined): string {
  if (typeof ms !== "number") return "?";
  const days = Math.floor((ms - Date.now()) / 86_400_000);
  if (days > 0) return `${days}d`;
  const h = Math.floor((ms - Date.now()) / 3_600_000);
  return h > 0 ? `${h}h` : "expired";
}

const ACCOUNT_HEADER = ["account", "email", "tokens", "access", "refresh", "web"];

function accountRow(rec: AccountRecord, activeName: string | null): string[] {
  const a = assess(rec.credential);
  const oauth = rec.credential.claudeAiOauth;
  const web = rec.webSession ? (rec.webSession.stale ? "stale" : "saved") : "-";
  return [
    rec.name === activeName ? `${rec.name} *` : rec.name,
    rec.oauthAccount.emailAddress,
    a.level,
    fmtExpiry(oauth.expiresAt),
    fmtExpiry(oauth.refreshTokenExpiresAt),
    web,
  ];
}

/** "90% (6d 23h)", "*" marking a cached reading */
function weeklyCell(u: AccountUsage | undefined, now: number): string {
  const week = u?.usage?.weekly;
  return week ? `${Math.round(week.pct)}%${u.cached ? "*" : ""} (${fmtReset(week, now)})` : "-";
}

/** Why a reading is cached or missing, one line per affected account. */
function cachedFootnote(usages: AccountUsage[], now: number): string[] {
  return usages.flatMap((u) => {
    if (u.cached && u.usage) return [`* ${u.name}: cached ${fmtAge(now - u.usage.fetchedAt)} (${u.error ?? "live read failed"})`];
    if (!u.usage && u.error) return [`${u.name}: usage unavailable (${u.error})`];
    return [];
  });
}

function printUsageTable(usages: AccountUsage[], activeName: string | null, best: Ranked | undefined, now: number): void {
  const rows = usages.map((u) => {
    const w = u.usage?.weekly;
    const asOf = !u.usage ? "-" : u.cached ? `${fmtAge(now - u.usage.fetchedAt)}*` : "live";
    return [
      u.name === activeName ? `${u.name} *` : u.name,
      u.email,
      fmtWindow(w),
      fmtReset(w, now),
      asOf,
      best?.name === u.name ? "← best" : "",
    ];
  });
  printTable(rows, ["account", "email", "weekly", "resets", "as of", ""]);
  for (const u of usages) {
    const details = u.usage ? fmtDetails(u.usage) : "";
    if (details) log.info(`${u.name}: ${details}`);
  }
  for (const f of cachedFootnote(usages, now)) log.info(f);
}

interface BestPick {
  usages: AccountUsage[];
  ranked: Ranked[];
  best: Ranked | undefined;
}

async function findBest(vault: Vault, active: ActiveState): Promise<BestPick> {
  const usages = await collectUsage(vault, active, { refresh: true });
  const ranked = rankAccounts(usages);
  return { usages, ranked, best: pickBest(ranked, await vault.activeAccount()) };
}

function printTable(rows: string[][], header: string[]): void {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]?.length ?? 0)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  console.log(line(header));
  console.log(widths.map((w, i) => (header[i] ? "-" : " ").repeat(w)).join("  ").trimEnd());
  for (const r of rows) console.log(line(r));
}

function describeCaStatus(): string {
  const ca = systemCaStatus();
  switch (ca?.mode) {
    case "added":
      return `trusting ${ca.count} extra root(s) from the OS certificate store (TLS-inspecting proxy?)`;
    case "none-needed":
      return "Node's bundled roots (the OS store adds nothing)";
    case "disabled":
      return "OS certificate store disabled by MACSUB_SYSTEM_CA=0";
    case "failed":
      return `couldn't load the OS certificate store: ${ca.detail}`;
    default:
      return `this Node (${process.version}) can't load the OS certificate store; if requests fail with a certificate error: ${TLS_TRUST_HINT}`;
  }
}

/** After a swap: where both accounts stand, plus a nudge when toggling
 *  landed on the worse one. Never fails the swap. */
async function printSwapUsage(vault: Vault, active: ActiveState, name: string, pick: BestPick | undefined): Promise<void> {
  try {
    // after a toggle, don't refresh the outgoing account: sessions still running
    // on it hold its refresh token
    const usages = pick?.usages ?? (await collectUsage(vault, active, { refresh: false }));
    const now = Date.now();
    for (const u of usages) {
      const w = u.usage?.weekly;
      const mark = u.cached ? "*" : "";
      const text = u.usage
        ? `weekly ${w ? `${Math.round(w.pct)}%${mark} (resets ${fmtReset(w, now)})` : "-"}`
        : "usage unavailable";
      log.info(`${u.name === name ? "→" : " "} ${u.name}: ${text}`);
    }
    for (const f of cachedFootnote(usages, now)) log.info(f);
    if (!pick) {
      const best = pickBest(rankAccounts(usages, now), name);
      if (best && best.name !== name) log.info(`tip: ${best.name} looks better right now; macsub swap --best`);
    }
  } catch {
    /* usage is informational */
  }
}

/** Hook payload on stdin (Claude Code pipes JSON); undefined for a TTY, bad JSON or a slow pipe. */
async function readStdinJson(timeoutMs: number): Promise<Record<string, unknown> | undefined> {
  if (process.stdin.isTTY) return undefined;
  const chunks: Buffer[] = [];
  const read = new Promise<void>((resolve) => {
    process.stdin.on("data", (c: Buffer) => chunks.push(c));
    process.stdin.on("end", () => resolve());
    process.stdin.on("error", () => resolve());
  });
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([read, new Promise<void>((r) => (timer = setTimeout(r, timeoutMs)))]);
  clearTimeout(timer);
  process.stdin.pause();
  try {
    const v: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function limitNotice(r: AutoResult): [string, string] {
  switch (r.action) {
    case "swapped":
      return [`macsub: switched to ${r.to}`, `Rate limit hit on ${r.from ?? "the old account"}. ${r.to}: ${r.reason}. Resume with: claude --continue`];
    case "kept":
      return [`macsub: staying on ${r.from}`, `Rate limit hit, but ${r.reason}.`];
    default:
      return ["macsub: no switch", `Rate limit hit; ${r.reason}.`];
  }
}

/** macOS notification (text passed as argv, never interpolated into AppleScript); stderr elsewhere. */
async function notify(title: string, body: string): Promise<void> {
  if (process.platform === "darwin") {
    try {
      await execFileP("osascript", [
        "-e",
        "on run argv",
        "-e",
        "display notification (item 2 of argv) with title (item 1 of argv)",
        "-e",
        "end run",
        title,
        body,
      ]);
      return;
    } catch {
      /* fall through */
    }
  }
  process.stderr.write(`${title}: ${body}\n`);
}

async function readStoredPassword(name: string): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  try {
    const { stdout } = await execFileP("security", ["find-generic-password", "-s", "macsub-password", "-a", name, "-w"]);
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function promptPassword(name: string): Promise<string | undefined> {
  const rl = createInterface({
    input: process.stdin,
    output: new Writable({ write: (_c: unknown, _e: unknown, cb: (err?: Error | null) => void) => cb() }),
    terminal: true,
  });
  try {
    const pw = await rl.question(`password for ${name} (input hidden, stored in macOS Keychain): `);
    return pw.trim() || undefined;
  } finally {
    rl.close();
  }
}

async function requireAccount(vault: Vault, name: string): Promise<AccountRecord> {
  const rec = await vault.get(name);
  if (rec === null) {
    const names = (await vault.list()).map((r) => r.name).join(", ") || "(vault is empty)";
    usage(`unknown account "${name}". Vaulted: ${names}`);
  }
  return rec;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log(HELP);
    return 0;
  }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    console.log(packageVersion());
    return 0;
  }

  if (cmd === "kiro") {
    const { runKiro } = await import("./kiro/command.js");
    return runKiro(rest);
  }

  // before any request: TLS-inspecting proxies need the OS certificate store.
  // The status line never makes one, and it renders often.
  if (cmd !== "statusline") trustSystemCAs();
  if (cmd === "codex") {
    const { runCodex } = await import("./codex/command.js");
    return runCodex(rest);
  }
  const vault: Vault = createVault();
  const active: ActiveState = createActiveState();

  switch (cmd) {
    case "add": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { "session-key": { type: "string" } },
        allowPositionals: true,
      });
      const name = positionals[0];
      if (!name) usage("macsub add <name>");
      const cred = await active.readCredential();
      if (cred === null) usage("no Claude Code login found — run `claude auth login` first, then `macsub add <name>`");
      const identity = await active.readOauthAccount();
      const { record: rec, replacedOtherAccount } = buildAddedRecord({
        name,
        existing: await vault.get(name),
        credential: cred,
        identity,
        ...(values["session-key"] ? { sessionKey: String(values["session-key"]) } : {}),
      });
      if (replacedOtherAccount) {
        log.warn(`"${name}" held another account; replaced it (its saved web session was dropped)`);
      }
      await vault.save(rec);
      await vault.setActive(name);
      log.info(`vaulted "${name}" (${rec.oauthAccount.emailAddress})`);
      if (!rec.webSession) {
        log.info(`tip: save the claude.ai session cookie to enable headless re-login:\n` +
          `    macsub rm ${name} && claude auth login (as this account) … or edit ~/.macsub/accounts/${name}.json —\n` +
          `    see README "Web session capture"`);
      }
      return 0;
    }

    case "ls": {
      const recs = await vault.list();
      if (recs.length === 0) {
        log.info("vault is empty — `macsub add <name>` after logging in with Claude Code");
        return 0;
      }
      const activeName = await vault.activeAccount();
      const now = Date.now();
      // live usage where the access token is still valid, cached otherwise;
      // ls never refreshes tokens
      const usages = await collectUsage(vault, active, { refresh: false }).catch((): AccountUsage[] => []);
      const byName = new Map(usages.map((u) => [u.name, u]));
      printTable(
        recs.map((r) => [...accountRow(r, activeName), weeklyCell(byName.get(r.name), now)]),
        [...ACCOUNT_HEADER, "weekly"],
      );
      for (const f of cachedFootnote(usages, now)) log.info(f);
      return 0;
    }

    case "usage": {
      const { values } = parseArgs({
        args: rest,
        options: { json: { type: "boolean" }, "refresh-cache": { type: "boolean" } },
      });
      if (values["refresh-cache"]) {
        // the status line's detached refresher: no token refreshes, no output
        await collectUsage(vault, active, { refresh: false }).catch(() => []);
        return 0;
      }
      const usages = await collectUsage(vault, active, { refresh: true });
      const now = Date.now();
      const activeName = await vault.activeAccount();
      const ranked = rankAccounts(usages, now);
      const best = pickBest(ranked, activeName);
      const degraded = usages.some((u) => !u.usage || u.cached);
      if (values.json) {
        const accounts = usages.map((u) => ({ ...u, active: u.name === activeName, rank: ranked.find((r) => r.name === u.name) }));
        console.log(JSON.stringify({ best: best?.name ?? null, accounts }, null, 2));
        return degraded ? 2 : 0;
      }
      if (usages.length === 0) {
        log.info("vault is empty: `macsub add <name>` after logging in with Claude Code");
        return 0;
      }
      printUsageTable(usages, activeName, best, now);
      const [head, ...rest2] = explainPick(best, ranked, now);
      log.step(head!);
      for (const l of rest2) log.info(l);
      if (best && best.name !== activeName) log.info("switch with: macsub swap --best");
      return degraded ? 2 : 0;
    }

    case "on-limit": {
      const payload = await readStdinJson(1_000);
      const error = typeof payload?.error === "string" ? payload.error : undefined;
      if (error !== undefined && error !== "rate_limit") return 0;
      const r = await autoBest(vault, active, {
        trigger: "limit",
        timeoutMs: 8_000,
        planLimit: isPlanLimit(typeof payload?.last_assistant_message === "string" ? payload.last_assistant_message : undefined),
      });
      if (!r.busy && !r.alreadyMoved) await notify(...limitNotice(r));
      return 0;
    }

    case "statusline": {
      try {
        const p = pathsFor();
        const [recs, activeName, cache, limits] = await Promise.all([
          vault.list(),
          vault.activeAccount(),
          readUsageCache(p.usageCacheFile),
          readLimits(limitsFileFor(p.usageCacheFile)),
        ]);
        const names = recs.map((r) => r.name);
        const now = Date.now();
        process.stdout.write(renderStatusline({ names, activeName, cache, limits: limits.until, now, color: !process.env.NO_COLOR }));
        if (names.length > 0 && needsRefresh(names, cache, now)) {
          await spawnBackgroundRefresh(join(p.macsubHome, ".usage-refresh"), now);
        }
      } catch {
        /* a status line prints nothing rather than an error */
      }
      return 0;
    }

    case "mode": {
      const m = rest[0];
      if (!m) {
        log.info(`bare \`macsub swap\` mode: ${(await readVaultConfig()).swapMode ?? "toggle"}`);
        return 0;
      }
      if (m !== "toggle" && m !== "best") usage("macsub mode [toggle|best]");
      await updateVaultConfig({ swapMode: m satisfies SwapMode });
      log.info(
        m === "best"
          ? "bare `macsub swap` now switches to the best account by usage"
          : "bare `macsub swap` now toggles between two accounts",
      );
      return 0;
    }

    case "current": {
      const activeName = await vault.activeAccount();
      const identity = await active.readOauthAccount();
      if (identity) log.info(`live login: ${identity.emailAddress}`);
      else log.info("live login: none found");
      log.info(`vault active account: ${activeName ?? "(none)"}`);
      for (const w of envOverrideWarnings(envOverrides())) log.warn(w);
      return identity || activeName ? 0 : 1;
    }

    case "swap":
    case "use":
    case "best": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          best: { type: "boolean" },
          toggle: { type: "boolean" },
          auto: { type: "boolean" },
          "max-age": { type: "string" },
          live: { type: "string" },
          timeout: { type: "string" },
        },
        allowPositionals: true,
      });
      let name = positionals[0];
      let wantBest = cmd === "best" || values.best === true || values.auto === true;
      if (wantBest && values.toggle) usage("--best/--auto and --toggle don't mix");
      if (name && (wantBest || values.toggle)) usage("name an account or pass --best/--toggle, not both");
      if (values.auto) {
        const r = await autoBest(vault, active, {
          trigger: "auto",
          maxAgeMs: parseDuration(values["max-age"] ?? "5m"),
          timeoutMs: values.timeout !== undefined ? parseDuration(values.timeout) : DEFAULT_AUTO_TIMEOUT_MS,
          // other sessions already running would stall on a swap: same policy as the watcher
          gate: async ({ to, recs, early }) => {
            const w = await import("./watch.js");
            const live = values.live ?? (await w.readWatchConfig()).live ?? w.DEFAULT_LIVE_POLICY;
            const policy = w.LIVE_POLICIES.includes(live as LivePolicyName) ? (live as LivePolicyName) : w.DEFAULT_LIVE_POLICY;
            return w.sessionGate(process.env, policy, { to, recs, early });
          },
        });
        if (r.action === "swapped") {
          process.stderr.write(`macsub: switched ${r.from ?? "(none)"} → ${r.to}: ${r.reason}. Running Claude Code sessions will ask whether to continue as ${r.to}.\n`);
        }
        return 0; // a launcher must never fail because of this
      }
      if (!name && !wantBest && !values.toggle) wantBest = (await readVaultConfig()).swapMode === "best";
      let pick: BestPick | undefined;
      if (wantBest) {
        log.step("reading usage for every account…");
        pick = await findBest(vault, active);
        const now = Date.now();
        for (const l of explainPick(pick.best, pick.ranked, now)) log.info(l);
        for (const f of cachedFootnote(pick.usages, now)) log.info(f);
        if (!pick.best) {
          log.err("can't pick without usage data; see: macsub usage");
          return 1;
        }
        if (pick.best.name === (await vault.activeAccount())) {
          log.info(`already on ${pick.best.name}, nothing to swap`);
          return 0;
        }
        name = pick.best.name;
      } else if (!name) {
        const { resolveToggle } = await import("./swap/toggle.js");
        name = (await resolveToggle(vault, active)).to;
      }
      await requireAccount(vault, name);
      // Refresh the target while it is only in the vault: once installed, running
      // Claude Code sessions see an expired token and race to refresh it.
      // Best effort: the post-swap ladder retries and reports any failure.
      try {
        const pre = await refreshAccount(vault, active, name, new OAuthClient());
        if (pre.level === "refreshed") log.info(`refreshed ${name} tokens before install`);
      } catch {
        /* fall through to the swap */
      }
      await recordSwap(limitsFileFor(pathsFor().usageCacheFile), await vault.activeAccount(), name, Date.now());
      const result = await swap(vault, active, name, { detectSessions: detectLiveSessions });
      const pidWarnings = result.warnings.filter((w) => w.includes("(pid "));
      const otherWarnings = result.warnings.filter((w) => !w.includes("(pid "));
      if (pidWarnings.length === 1) log.warn(pidWarnings[0]!);
      else if (pidWarnings.length > 1) {
        const pids = pidWarnings.flatMap((w) => [...w.matchAll(/\(pid (\d+)\)/g)].map((m) => m[1]!));
        log.warn(
          `${pidWarnings.length} live Claude Code sessions may hold the outgoing account in memory (pids ${pids.join(", ")}) — they are never killed; restart them to pick up the swap`,
        );
      }
      for (const w of otherWarnings) log.warn(w);
      if (result.outcome === "failed-unknown-account") usage(`unknown account "${name}"`);
      if (result.outcome.startsWith("failed")) {
        log.err(`swap failed: ${result.outcome}${result.detail ? ` — ${result.detail}` : ""}`);
        return 1;
      }
      log.info(`swapped ${result.from ?? "(none)"} → ${result.to}`);
      log.step("checking token health…");
      const health = await ensureHealthy(vault, active, name, { onNotify: (m) => log.warn(m) });
      if (health.level === "fresh") log.info("tokens valid");
      else if (health.level === "refreshed") log.info("tokens refreshed and installed");
      else {
        log.warn(`auto-login did not complete (${health.level})${health.detail ? `: ${health.detail}` : ""}`);
        return result.warnings.length > 0 ? 2 : 1;
      }
      await printSwapUsage(vault, active, name, pick);
      return result.warnings.length > 0 ? 2 : 0;
    }

    case "rm": {
      const name = rest[0];
      if (!name) usage("macsub rm <name>");
      await requireAccount(vault, name);
      await vault.remove(name);
      log.info(`removed "${name}"`);
      return 0;
    }

    case "rename": {
      const [from, to] = rest;
      if (!from || !to) usage("macsub rename <old> <new>");
      const { renameAccount } = await import("./vault/rename.js");
      await renameAccount(vault, from, to, { usageCacheFile: pathsFor().usageCacheFile });
      log.info(`renamed ${from} → ${to}`);
      return 0;
    }

    case "refresh": {
      const name = rest[0] ?? (await vault.activeAccount());
      if (!name) usage("no active account — `macsub refresh <name>`");
      await requireAccount(vault, name);
      const result = await refreshAccount(vault, active, name, new OAuthClient());
      if (result.level === "fresh") log.info(result.detail ?? "tokens already valid");
      else if (result.level === "refreshed") {
        log.info("refreshed");
        if ((await vault.activeAccount()) === name) log.info("installed into live state");
      } else {
        log.err(`refresh failed (${result.level})${result.detail ? `: ${result.detail}` : ""} — try: macsub login ${name}`);
        return 1;
      }
      return 0;
    }

    case "login": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          "store-password": { type: "boolean" },
          timeout: { type: "string" },
          "force-browser": { type: "boolean" },
          "no-install": { type: "boolean" },
        },
        allowPositionals: true,
      });
      const name = positionals[0];
      if (!name) usage("macsub login <name>");
      let loginTimeoutMs: number | undefined;
      if (values.timeout !== undefined) {
        try {
          loginTimeoutMs = resolveLoginTimeoutMs(values.timeout, {}, 0);
        } catch (e) {
          usage(`--timeout: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      const rec = await requireAccount(vault, name);
      let password = await readStoredPassword(name);
      if (values["store-password"]) {
        if (process.platform !== "darwin") usage("--store-password is macOS-only (Keychain)");
        const pw = await promptPassword(name);
        if (pw) {
          await execFileP("security", ["add-generic-password", "-U", "-s", "macsub-password", "-a", name, "-w", pw]);
          password = pw;
          log.info("password stored in Keychain");
        }
      }
      const result = await ensureHealthy(vault, active, name, {
        force: true,
        ...(values["force-browser"] ? { forceBrowser: true } : {}),
        ...(values["no-install"] ? { install: false } : {}),
        ...(password !== undefined ? { password } : {}),
        ...(loginTimeoutMs !== undefined ? { loginTimeoutMs } : {}),
        onNotify: (m) => log.warn(m),
      });
      if (result.level === "refreshed") {
        if (values["no-install"]) {
          log.info(`re-logged-in ${rec.oauthAccount.emailAddress}; saved in the vault only (live login untouched)`);
        } else if ((await vault.activeAccount()) === name) {
          log.info(`re-logged-in ${rec.oauthAccount.emailAddress} and installed`);
        } else {
          log.info(`re-logged-in ${rec.oauthAccount.emailAddress}; saved in the vault (not the active account, nothing installed)`);
        }
        return 0;
      }
      log.err(`login failed (${result.level})${result.detail ? `: ${result.detail}` : ""}`);
      return 1;
    }

    case "watch": {
      const sub = rest[0];
      const { values } = parseArgs({
        args: rest.slice(1),
        options: {
          every: { type: "string" },
          live: { type: "string" },
          "min-dwell": { type: "string" },
          "dry-run": { type: "boolean" },
          lines: { type: "string" },
        },
      });
      const w = await import("./watch.js");
      const live = values.live;
      if (live !== undefined && !w.LIVE_POLICIES.includes(live as LivePolicyName)) usage(`--live must be one of ${w.LIVE_POLICIES.join(", ")}`);
      switch (sub) {
        case "start": {
          const program = [process.execPath, realpathSync(process.argv[1]!)];
          const everyMs = values.every !== undefined ? parseDuration(values.every) : undefined;
          const minDwellMs = values["min-dwell"] !== undefined ? parseDuration(values["min-dwell"]) : undefined;
          if (values["dry-run"]) {
            const env = process.env;
            console.log(w.renderPlist({ program: [...program, "watch", "run"], everyMs: await w.effectiveWatchEveryMs(everyMs, env), env }));
            log.info(`would write ${w.plistPath(env)} and load it with launchctl; nothing changed`);
            return 0;
          }
          if (process.platform !== "darwin") {
            log.err("macsub watch start installs a launchd agent (macOS only); elsewhere run `macsub watch run` from cron or a systemd timer");
            return 1;
          }
          const r = await w.watchStart({
            program,
            ...(everyMs !== undefined ? { everyMs } : {}),
            ...(live !== undefined ? { live: live as LivePolicyName } : {}),
            ...(minDwellMs !== undefined ? { minDwellMs } : {}),
          });
          log.info(`watching: every ${fmtMinutes(r.cfg.everyMs!)}, live sessions: ${r.cfg.live ?? w.DEFAULT_LIVE_POLICY}`);
          log.info(`agent: ${r.plist}`);
          log.info(`log: tail -f ${join(pathsFor().macsubHome, "auto.log")}`);
          log.info("off: macsub watch stop");
          return 0;
        }
        case "stop": {
          const r = await w.watchStop();
          log.info(`watcher off${r.removed ? "; launchd agent removed" : ""}`);
          return 0;
        }
        case "status": {
          let n: number;
          try {
            n = w.parseWatchLines(values.lines);
          } catch (e) {
            usage((e as Error).message);
          }
          const st = await w.watchStatus();
          const on = st.enabled && !st.envOff;
          console.log(`watch: ${on ? "on" : "off"}${st.envOff ? " (MACSUB_WATCH=off)" : ""}`);
          console.log(`agent: ${st.installed ? st.plist : "not installed"}${st.installed ? (st.loaded ? " (loaded)" : " (NOT loaded: macsub watch start)") : ""}`);
          console.log(`every: ${fmtMinutes(st.everyMs)} · live sessions: ${st.live} · min gap between swaps: ${fmtMinutes(st.minDwellMs)}`);
          if (st.lastSwapAt !== undefined) console.log(`last watcher swap: ${new Date(st.lastSwapAt).toISOString()}`);
          console.log(`log: ${st.log}`);
          const lines = await w.watchLogTail(process.env, n);
          for (const l of lines) console.log(`  ${l}`);
          return 0;
        }
        case "run": {
          const r = await w.watchTick(vault, active, { dryRun: values["dry-run"] === true });
          if (process.stdout.isTTY || values["dry-run"]) console.log(`${r.action}: ${r.reason}`);
          if (r.action === "swapped") await notify(`macsub: switched to ${r.to}`, r.reason);
          return 0;
        }
        default:
          usage("macsub watch start|stop|status|run");
      }
      return 0;
    }

    case "doctor": {
      const p = pathsFor();
      log.info(`platform: ${process.platform}`);
      log.info(`vault:      ${p.macsubHome}`);
      log.info(`config dir: ${p.configDir}`);
      log.info(`credentials:${p.credentialsFile}`);
      log.info(`claude.json:${p.claudeJson}`);
      const cred = await active.readCredential();
      if (cred) {
        const a = assess(cred);
        log.info(`live credentials: present (${a.level}, access ${fmtExpiry(cred.claudeAiOauth.expiresAt)}, refresh ${fmtExpiry(cred.claudeAiOauth.refreshTokenExpiresAt)})`);
      } else {
        log.warn("live credentials: NOT found");
      }
      // what claude ACTUALLY authenticates with: env vars beat the keychain
      const overrides = envOverrides();
      if (overrides.length > 0) for (const w of envOverrideWarnings(overrides)) log.warn(w);
      else log.info("env overrides: none");
      for (const [label, lk] of [["oauth refresh lock", p.oauthRefreshLock], ["claude.lock", p.claudeLock], ["config lock", p.claudeJsonLock]] as const) {
        log.info(`${label}: ${existsSync(lk) ? "PRESENT (claude running?)" : "free"}`);
      }
      log.info(`TLS trust: ${describeCaStatus()}`);
      for (const url of [TOKEN_URL, USAGE_URL]) {
        const host = new URL(url).host;
        try {
          const r = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(8_000) });
          log.info(`network: ${host} reachable (HTTP ${r.status})`);
        } catch (err) {
          log.warn(`network: ${host} unreachable: ${describeError(err)}`);
        }
      }
      const base = await discoverBase();
      if (base) log.info(`Chrome debug endpoint: ${base} (browser agent ready)`);
      else log.warn("Chrome debug endpoint: none found — start Chrome with --remote-debugging-port for the login agent ($CDP_BASE overrides)");
      const recs = await vault.list();
      if (recs.length > 0) {
        const activeName = await vault.activeAccount();
        printTable(recs.map((r) => accountRow(r, activeName)), ACCOUNT_HEADER);
      }
      // env overrides are a warning, not a failure: macsub itself still works
      return overrides.length > 0 ? 2 : 0;
    }

    default:
      usage(`unknown command "${cmd}"`);
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    log.err(describeError(err));
    process.exit(1);
  },
);
