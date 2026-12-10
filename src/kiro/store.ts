/** Kiro CLI's live login (kiro-cli 3.x).
 *
 * Kiro keeps its login in one SQLite file (macOS:
 * ~/Library/Application Support/kiro-cli/data.sqlite3; Linux:
 * $XDG_DATA_HOME/kiro-cli or ~/.local/share/kiro-cli):
 *  - table auth_kv(key TEXT PRIMARY KEY, value TEXT): one JSON row per sign-in
 *    method, e.g. kirocli:social:token, kirocli:odic:token,
 *    kirocli:odic:device-registration, kirocli:external-idp:token
 *  - table state(key TEXT PRIMARY KEY, value BLOB): api.codewhisperer.profile,
 *    the selected profile {arn, profile_name}
 * The same file holds conversations and history, so macsub only ever reads and
 * replaces these rows, in one transaction, and never copies the file.
 *
 * node:sqlite is loaded lazily so the Claude commands keep working on Node
 * versions without it. */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** auth_kv rows that belong to one signed-in account */
export const ACCOUNT_KEY_RE = /^kirocli:(social|odic|external-idp):/;
export const PROFILE_KEY = "api.codewhisperer.profile";

export interface KiroProfile {
  /** how the state row stored it: SQLite text, or a blob (kept as base64) */
  type: "text" | "blob";
  value: string;
}

export interface KiroLogin {
  /** auth_kv key → value (JSON text), only keys matching ACCOUNT_KEY_RE */
  auth: Record<string, string>;
  profile: KiroProfile | null;
}

export function kiroDbPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const override = env.MACSUB_KIRO_DB;
  if (typeof override === "string" && override.length > 0) return override;
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  if (platform === "darwin") return join(home, "Library", "Application Support", "kiro-cli", "data.sqlite3");
  const xdg = env.XDG_DATA_HOME;
  const base = typeof xdg === "string" && xdg.length > 0 ? xdg : join(home, ".local", "share");
  return join(base, "kiro-cli", "data.sqlite3");
}

type Db = import("node:sqlite").DatabaseSync;

let sqliteMod: typeof import("node:sqlite") | null = null;

async function loadSqlite(): Promise<typeof import("node:sqlite")> {
  if (sqliteMod) return sqliteMod;
  // node:sqlite prints an ExperimentalWarning on load; it is noise for a CLI
  const orig = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    const msg = typeof w === "string" ? w : w.message;
    if (/sqlite/i.test(msg)) return;
    (orig as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try {
    sqliteMod = await import("node:sqlite");
    return sqliteMod;
  } catch {
    throw new Error(`macsub kiro needs Node 22.13 or newer (node:sqlite); this is Node ${process.versions.node}`);
  } finally {
    process.emitWarning = orig;
  }
}

function sameLogin(a: KiroLogin, b: KiroLogin): boolean {
  const ka = Object.keys(a.auth).sort();
  const kb = Object.keys(b.auth).sort();
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i] || a.auth[k] !== b.auth[k])) return false;
  return (a.profile?.type ?? null) === (b.profile?.type ?? null) && (a.profile?.value ?? null) === (b.profile?.value ?? null);
}
export { sameLogin };

export function hasLogin(l: KiroLogin | null): l is KiroLogin {
  return l !== null && Object.keys(l.auth).some((k) => k.endsWith(":token"));
}

export class KiroStore {
  constructor(readonly dbPath: string = kiroDbPath()) {}

  private async open(readOnly: boolean): Promise<Db> {
    const { DatabaseSync } = await loadSqlite();
    const db = new DatabaseSync(this.dbPath, { readOnly });
    // Kiro sessions write this file too (token refresh, history)
    db.exec("PRAGMA busy_timeout = 5000");
    return db;
  }

  /** the live login, or null when Kiro has no database yet */
  async read(): Promise<KiroLogin | null> {
    if (!existsSync(this.dbPath)) return null;
    const db = await this.open(true);
    try {
      return readRows(db);
    } finally {
      db.close();
    }
  }

  /** replace the account rows with `login`'s, in one transaction: rows of a
   *  sign-in method `login` lacks are deleted so a stale one can't win; other
   *  auth_kv rows, state rows and all other tables are untouched */
  async write(login: KiroLogin): Promise<void> {
    if (!existsSync(this.dbPath)) {
      throw new Error(`no Kiro database at ${this.dbPath}: run kiro-cli once (kiro-cli login) first`);
    }
    const db = await this.open(false);
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        const keys = (db.prepare("SELECT key FROM auth_kv").all() as Array<{ key: string }>).map((r) => r.key);
        const del = db.prepare("DELETE FROM auth_kv WHERE key = ?");
        for (const k of keys) if (ACCOUNT_KEY_RE.test(k)) del.run(k);
        const ins = db.prepare("INSERT OR REPLACE INTO auth_kv(key, value) VALUES (?, ?)");
        for (const [k, v] of Object.entries(login.auth)) {
          if (!ACCOUNT_KEY_RE.test(k)) throw new Error(`refusing to write a non-account Kiro key: ${k}`);
          ins.run(k, v);
        }
        if (login.profile === null) {
          db.prepare("DELETE FROM state WHERE key = ?").run(PROFILE_KEY);
        } else {
          const v = login.profile.type === "blob" ? Buffer.from(login.profile.value, "base64") : login.profile.value;
          db.prepare("INSERT OR REPLACE INTO state(key, value) VALUES (?, ?)").run(PROFILE_KEY, v);
        }
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    } finally {
      db.close();
    }
  }
}

function readRows(db: Db): KiroLogin {
  const auth: Record<string, string> = {};
  for (const r of db.prepare("SELECT key, value FROM auth_kv").all() as Array<{ key: string; value: unknown }>) {
    if (ACCOUNT_KEY_RE.test(r.key) && typeof r.value === "string") auth[r.key] = r.value;
  }
  let profile: KiroProfile | null = null;
  const row = db.prepare("SELECT value FROM state WHERE key = ?").get(PROFILE_KEY) as { value: unknown } | undefined;
  if (row && typeof row.value === "string") profile = { type: "text", value: row.value };
  else if (row && row.value instanceof Uint8Array) profile = { type: "blob", value: Buffer.from(row.value).toString("base64") };
  return { auth, profile };
}

/** earliest access-token expiry across the login's token rows (epoch ms), or null */
export function accessExpiry(login: KiroLogin): number | null {
  let min: number | null = null;
  for (const [k, v] of Object.entries(login.auth)) {
    if (!k.endsWith(":token")) continue;
    try {
      const obj = JSON.parse(v) as { expires_at?: unknown; expiresAt?: unknown };
      const raw = obj.expires_at ?? obj.expiresAt;
      const t = typeof raw === "string" ? Date.parse(raw) : typeof raw === "number" ? raw : NaN;
      if (Number.isFinite(t)) min = min === null ? t : Math.min(min, t);
    } catch {
      // unparseable row: no expiry to report
    }
  }
  return min;
}

/** "social/github", "odic", ... from the token rows (no secrets) */
export function loginMethod(login: KiroLogin): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(login.auth)) {
    const m = /^kirocli:([a-z-]+):token$/.exec(k);
    if (!m) continue;
    let provider = "";
    try {
      const p = (JSON.parse(v) as { provider?: unknown }).provider;
      if (typeof p === "string") provider = `/${p.toLowerCase()}`;
    } catch {
      /* none */
    }
    parts.push(`${m[1]}${provider}`);
  }
  return parts.length > 0 ? parts.sort().join("+") : "-";
}
