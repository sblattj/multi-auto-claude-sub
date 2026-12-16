/** `macsub kiro …`: Kiro CLI account switching. */

import { parseArgs } from "node:util";
import { log } from "../util/log.js";
import { KiroStore, accessExpiry, hasLogin, kiroDbPath, loginMethod } from "./store.js";
import { KiroVault, kiroVaultHome } from "./vault.js";
import { cliWhoami, psKiroSessions } from "./cli-probe.js";
import { type KiroDeps, backfillIdentity, kiroAdd, kiroLogout, kiroSwap, kiroToggleTarget } from "./accounts.js";
import { sameLogin } from "./store.js";

export const KIRO_HELP = `macsub kiro: switch between Kiro CLI accounts

Usage:
  macsub kiro add <name> [--force]       save the CURRENT Kiro login (kiro-cli login first) as <name>
  macsub kiro ls                         list saved Kiro accounts (* = active)
  macsub kiro current                    the active account and who kiro-cli says is logged in
  macsub kiro swap [name] [--discard-live]
                                         install another saved account (alias: use); with
                                         exactly two accounts a bare swap toggles
  macsub kiro logout                     save the live login, then clear it on this machine
                                         only, so kiro-cli login can sign in another account
  macsub kiro rm <name>                  remove an account from the Kiro vault

New kiro-cli sessions use the swapped account at once. Running sessions keep their
current token in memory and read the new login at their next token refresh (Kiro access
tokens last about an hour); restart one (kiro-cli chat --resume) to move it now.

Env: MACSUB_KIRO_DB (Kiro database path), MACSUB_KIRO_CLI (kiro-cli binary; it must
read the same database, since macsub asks it who is logged in).`;

function fmtIn(ms: number | null, now: number): string {
  if (ms === null) return "?";
  const d = ms - now;
  if (d <= 0) return "expired";
  const m = Math.round(d / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d`;
}

function fmtClock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function table(rows: string[][], header: string[]): void {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]?.length ?? 0)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  console.log(line(header));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const r of rows) console.log(line(r));
}

export function defaultKiroDeps(env: NodeJS.ProcessEnv = process.env): KiroDeps {
  return {
    store: new KiroStore(kiroDbPath(env)),
    vault: new KiroVault(kiroVaultHome(env)),
    whoami: cliWhoami(env),
    detectSessions: psKiroSessions(),
  };
}

export async function runKiro(args: string[], deps: KiroDeps = defaultKiroDeps()): Promise<number> {
  const [sub, ...rest] = args;
  const now = (deps.now ?? Date.now)();
  switch (sub) {
    case undefined:
    case "-h":
    case "--help":
    case "help":
      console.log(KIRO_HELP);
      return sub === undefined ? 1 : 0;

    case "add": {
      const { values, positionals } = parseArgs({ args: rest, options: { force: { type: "boolean" } }, allowPositionals: true });
      const name = positionals[0];
      if (!name) return usageErr("macsub kiro add <name> [--force]");
      const { record, warnings } = await kiroAdd(deps, name, { force: values.force === true });
      for (const w of warnings) log.warn(w);
      const who = record.identity ? record.identity.email : "email unknown";
      log.info(`saved Kiro account "${name}" (${who}, ${loginMethod(record.login)})`);
      return warnings.length > 0 ? 2 : 0;
    }

    case "logout": {
      const { savedAs } = await kiroLogout(deps);
      if (savedAs === null) log.info("no live Kiro login; nothing to clear");
      else log.info(`saved the live login as "${savedAs}" and cleared it on this machine; now run kiro-cli login`);
      return 0;
    }

    case "ls": {
      const recs = await deps.vault.list();
      if (recs.length === 0) {
        log.info("no Kiro accounts saved: `kiro-cli login`, then `macsub kiro add <name>`");
        return 0;
      }
      const active = await deps.vault.activeAccount();
      table(
        recs.map((r) => [
          r.name === active ? `${r.name} *` : r.name,
          r.identity?.email ?? "?",
          loginMethod(r.login),
          fmtIn(accessExpiry(r.login), now),
        ]),
        ["account", "email", "method", "access"],
      );
      log.info("access = saved access token; Kiro refreshes it on its own after a swap");
      return 0;
    }

    case "current": {
      const active = await deps.vault.activeAccount();
      log.info(`active Kiro account: ${active ?? "(none)"}`);
      const live = await deps.store.read();
      if (!hasLogin(live)) {
        log.warn(`no live Kiro login in ${deps.store.dbPath}`);
        return 2;
      }
      try {
        let rec = active ? await deps.vault.get(active) : null;
        if (rec && !rec.identity && sameLogin(rec.login, live!)) {
          // saved without an email (#18): fill it in while its own rows are live
          const filled = await deps.vault.withLock(async () => {
            const now = await deps.store.read();
            return now && sameLogin(rec!.login, now) ? (await backfillIdentity(deps, rec!, now)).owner : null;
          });
          if (filled?.identity) {
            rec = filled;
            log.info(`saved the email ${filled.identity.email} for "${filled.name}"`);
          }
        }
        const id = await deps.whoami();
        log.info(`kiro-cli login: ${id.email}${id.provider ? ` via ${id.provider}` : ""}`);
        if (rec?.identity && rec.identity.email.toLowerCase() !== id.email.toLowerCase()) {
          log.warn(`the live login is not "${active}" (${rec.identity.email}); it was changed outside macsub`);
          return 2;
        }
        if (rec && !rec.identity && !sameLogin(rec.login, live!)) {
          // saved without an email and its rows aren't live: another login, or the same one after a token refresh
          log.warn(`macsub can't confirm the live login is "${active}" (saved without an email); if it is, run macsub kiro add ${active} --force`);
          return 2;
        }
      } catch (e) {
        log.warn((e as Error).message);
        return 2;
      }
      if (process.env.KIRO_API_KEY) log.info("note: KIRO_API_KEY is set; Kiro uses it only when no login is signed in");
      return 0;
    }

    case "swap":
    case "use": {
      const { values, positionals } = parseArgs({ args: rest, options: { "discard-live": { type: "boolean" } }, allowPositionals: true });
      const name = positionals[0] ?? (await kiroToggleTarget(deps.vault));
      const r = await kiroSwap(deps, name, { discardLive: values["discard-live"] === true });
      for (const w of r.warnings) log.warn(w);
      if (r.alreadyActive) {
        log.info(`"${name}" is already the live Kiro login${r.savedLiveAs ? " (vault copy updated)" : ""}`);
        return 0;
      }
      log.info(`Kiro: ${r.from ?? "(no saved account)"} → ${r.to}${r.savedLiveAs ? ` ("${r.savedLiveAs}" saved with its newest token first)` : ""}`);
      log.info("new kiro-cli sessions use it now");
      if (r.runningSessions.length > 0) {
        const by = r.runningMoveBy !== null && r.runningMoveBy > now ? ` by about ${fmtClock(r.runningMoveBy)} (their token refresh)` : " at their next token refresh";
        log.info(`running kiro-cli sessions (pid ${r.runningSessions.join(", ")}) switch${by}; restart one with kiro-cli chat --resume to switch it now`);
      }
      return r.warnings.length > 0 ? 2 : 0;
    }

    case "rm": {
      const name = rest[0];
      if (!name) return usageErr("macsub kiro rm <name>");
      await deps.vault.withLock(() => deps.vault.remove(name));
      log.info(`removed Kiro account "${name}" (the live Kiro login is unchanged)`);
      return 0;
    }

    default:
      return usageErr(`unknown kiro command "${sub}"`);
  }
}

function usageErr(msg: string): number {
  log.err(msg);
  console.log(KIRO_HELP);
  return 1;
}
