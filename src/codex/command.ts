/** `macsub codex …`: Codex CLI (ChatGPT sign-in) account switching. */

import { parseArgs } from "node:util";
import { log } from "../util/log.js";
import { pickBest, rankAccounts } from "../usage/rank.js";
import { CodexStore, codexHome } from "./store.js";
import { CodexVault, codexVaultHome } from "./vault.js";
import { accessExpiry, describe, hasLogin, identityOf, sameIdentity } from "./identity.js";
import { defaultFetch } from "./oauth.js";
import { type CodexUsage, toCandidate } from "./usage.js";
import { psCodexAppServers, psCodexSessions } from "./sessions.js";
import { type CodexDeps, codexAdd, codexHealth, codexLogout, codexSwap, codexToggleTarget, codexUsageAll } from "./accounts.js";

export const CODEX_HELP = `macsub codex: switch between Codex CLI (ChatGPT) accounts

Usage:
  macsub codex add <name> [--force]      save the CURRENT Codex login (codex login first) as <name>
  macsub codex ls                        list saved Codex accounts (* = active)
  macsub codex current                   the active account and whose login Codex holds
  macsub codex health [name...] [--offline]
                                         check each saved login works (refreshes saved,
                                         not-live copies whose access token is due)
  macsub codex usage [--json]            plan, 5-hour and weekly limits per account
  macsub codex swap [name] [--best] [--discard-live]
                                         install another saved account (alias: use); with
                                         exactly two accounts a bare swap toggles; --best
                                         picks by usage, the same rule as Claude accounts
  macsub codex logout [--discard-live]   save the live login, then remove it on this machine
                                         only, so codex login can sign in another account;
                                         --discard-live removes a login macsub can't save
  macsub codex rm <name>                 remove an account from the Codex vault

New codex sessions use the swapped account at once. A running codex keeps its tokens in
memory and refuses a login for a different account when it next reads auth.json, so
restart running sessions (codex resume) after a swap, and the Codex app or IDE extension
(they run codex app-server).

Only file storage is supported (cli_auth_credentials_store = "file", Codex's default).

Env: CODEX_HOME (Codex's home, default ~/.codex), MACSUB_CODEX_HOME (overrides it for macsub).`;

function fmtIn(ms: number | null | undefined, now: number): string {
  if (ms === null || ms === undefined) return "?";
  const d = ms - now;
  if (d <= 0) return "expired";
  const m = Math.round(d / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d`;
}

function table(rows: string[][], header: string[]): void {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]?.length ?? 0)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  console.log(line(header));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const r of rows) console.log(line(r));
}

function fmtWindow(w: CodexUsage["short"], now: number): string {
  if (!w) return "-";
  return `${Math.round(w.pct)}% (resets ${fmtIn(w.resetsAt, now)})`;
}

export function defaultCodexDeps(env: NodeJS.ProcessEnv = process.env): CodexDeps {
  return {
    store: new CodexStore(codexHome(env)),
    vault: new CodexVault(codexVaultHome(env)),
    fetch: defaultFetch,
    detectSessions: psCodexSessions(),
    detectAppServers: psCodexAppServers(),
  };
}

export async function runCodex(args: string[], deps: CodexDeps = defaultCodexDeps()): Promise<number> {
  const [sub, ...rest] = args;
  const now = (deps.now ?? Date.now)();
  switch (sub) {
    case undefined:
    case "-h":
    case "--help":
    case "help":
      console.log(CODEX_HELP);
      return sub === undefined ? 1 : 0;

    case "add": {
      const { values, positionals } = parseArgs({ args: rest, options: { force: { type: "boolean" } }, allowPositionals: true });
      const name = positionals[0];
      if (!name) return usageErr("macsub codex add <name> [--force]");
      const { record, warnings } = await codexAdd(deps, name, { force: values.force === true });
      for (const w of warnings) log.warn(w);
      log.info(`saved Codex account "${name}" (${describe(record.identity)})`);
      return warnings.length > 0 ? 2 : 0;
    }

    case "logout": {
      const { values } = parseArgs({ args: rest, options: { "discard-live": { type: "boolean" } }, allowPositionals: false });
      const r = await codexLogout(deps, { discardLive: values["discard-live"] === true });
      for (const w of r.warnings) log.warn(w);
      if (!r.cleared) log.info("no live Codex login; nothing to clear");
      else if (r.savedAs === null) log.info("removed the live login on this machine; now run codex login");
      else log.info(`saved the live login as "${r.savedAs}" and removed it on this machine; now run codex login`);
      return r.warnings.length > 0 ? 2 : 0;
    }

    case "ls": {
      const recs = await deps.vault.list();
      if (recs.length === 0) {
        log.info("no Codex accounts saved: `codex login`, then `macsub codex add <name>`");
        return 0;
      }
      const active = await deps.vault.activeAccount();
      table(
        recs.map((r) => [r.name === active ? `${r.name} *` : r.name, r.identity?.email ?? "?", r.identity?.plan ?? "?", fmtIn(accessExpiry(r.auth), now)]),
        ["account", "email", "plan", "access"],
      );
      return 0;
    }

    case "current": {
      const active = await deps.vault.activeAccount();
      log.info(`active Codex account: ${active ?? "(none)"}`);
      const live = await deps.store.read();
      if (!live || !hasLogin(live.auth)) {
        log.warn(`no ChatGPT login in ${deps.store.authPath}`);
        return 2;
      }
      const id = identityOf(live.auth);
      log.info(`Codex login: ${describe(id)}`);
      const rec = active ? await deps.vault.get(active) : null;
      if (rec && !sameIdentity(rec.identity, id)) {
        log.warn(`the live login is not "${active}" (${describe(rec.identity)}); it was changed outside macsub`);
        return 2;
      }
      return 0;
    }

    case "health": {
      const { values, positionals } = parseArgs({ args: rest, options: { offline: { type: "boolean" } }, allowPositionals: true });
      const rows = await codexHealth(deps, { ...(positionals.length > 0 ? { names: positionals } : {}), offline: values.offline === true });
      if (rows.length === 0) {
        log.info("no Codex accounts saved");
        return 0;
      }
      table(
        rows.map((r) => [r.name, r.identity?.email ?? "?", r.level, fmtIn(r.accessExpiresAt, now), r.detail ?? r.probeError ?? ""]),
        ["account", "email", "state", "access", "note"],
      );
      return rows.some((r) => r.level === "needs-login") ? 1 : 0;
    }

    case "usage": {
      const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } }, allowPositionals: false });
      const rows = await codexUsageAll(deps);
      if (values.json) {
        console.log(JSON.stringify(rows.map((r) => ({ name: r.name, email: r.identity?.email ?? null, live: r.live, usage: r.usage ?? null, error: r.error ?? null })), null, 2));
        return 0;
      }
      table(
        rows.map((r) => [
          r.live ? `${r.name} (live)` : r.name,
          r.usage?.plan ?? r.identity?.plan ?? "?",
          fmtWindow(r.usage?.short, now),
          fmtWindow(r.usage?.weekly, now),
          r.error ?? "",
        ]),
        ["account", "plan", "5-hour", "weekly", "note"],
      );
      return 0;
    }

    case "swap":
    case "use": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { "discard-live": { type: "boolean" }, best: { type: "boolean" } },
        allowPositionals: true,
      });
      let name = positionals[0];
      if (values.best) {
        if (name) return usageErr("give a name or --best, not both");
        const rows = await codexUsageAll(deps);
        const ranked = rankAccounts(
          rows.filter((r) => !r.error || r.usage).map((r) => toCandidate(r.name, r.usage)),
          now,
        );
        const best = pickBest(ranked, await deps.vault.activeAccount());
        if (!best) {
          log.warn("no Codex account has usage data; nothing to pick from");
          return 2;
        }
        name = best.name;
      }
      name ??= await codexToggleTarget(deps.vault);
      const r = await codexSwap(deps, name, { discardLive: values["discard-live"] === true });
      for (const w of r.warnings) log.warn(w);
      if (r.alreadyActive) {
        log.info(`"${name}" is already the live Codex login`);
        return 0;
      }
      log.info(`Codex: ${r.from ?? "(no saved account)"} → ${r.to}`);
      log.info("new codex sessions use it now");
      if (r.runningSessions.length > 0) {
        log.info(`running codex sessions (pid ${r.runningSessions.join(", ")}) keep the old account; restart them (codex resume) to switch`);
      }
      if (r.runningAppServers.length > 0) {
        log.info(`running Codex app servers (pid ${r.runningAppServers.join(", ")}) keep the old account; restart the Codex app or IDE extension to switch`);
      }
      return r.warnings.length > 0 ? 2 : 0;
    }

    case "rm": {
      const name = rest[0];
      if (!name) return usageErr("macsub codex rm <name>");
      await deps.vault.withLock(() => deps.vault.remove(name));
      log.info(`removed Codex account "${name}" (the live Codex login is unchanged)`);
      return 0;
    }

    default:
      return usageErr(`unknown codex command "${sub}"`);
  }
}

function usageErr(msg: string): number {
  log.err(msg);
  console.log(CODEX_HELP);
  return 1;
}
