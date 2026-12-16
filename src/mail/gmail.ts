/**
 * Finds claude.ai's sign-in email ("Your secure link to Claude is here") in the
 * user's own Gmail and returns its magic link, so the login agent can finish the
 * email step unattended (SPEC §6). The mail carries no code: only a link
 * `https://claude.ai/magic-link#<nonce>:<base64url email>`; the code appears on
 * the page that link opens.
 *
 * Read-only Gmail REST over Google OAuth "authorized user" token files (the
 * format google_workspace_mcp writes). One file per inbox; every inbox is read.
 * Files are never written; access tokens live in memory only. Errors carry
 * fixed text only: never a token, link, body, sender or address.
 */
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";
import type { MagicLinkSource } from "../types.js";

interface TokenFile {
  client_id?: string;
  client_secret?: string;
  refresh_token?: string;
  token?: string;
  expiry?: string;
  token_uri?: string;
}
interface Part {
  mimeType?: string;
  body?: { data?: string };
  parts?: Part[];
}

const API = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
/** The sender domain of claude.ai's login mail (2026-11-28). */
const QUERY_FROM = "from:mail.anthropic.com";
const LINK_RX = /https:\/\/claude\.ai\/magic-link(?:\?[^"'#\s<>]*)?#[^"'\s<>]+/g;

/**
 * The token files to read, in order of precedence:
 * $MACSUB_GMAIL_TOKEN_FILE, then $APINJ_GMAIL_TOKEN_FILE (both one path or
 * several joined by ":"), then every `<address>.json` in google_workspace_mcp's
 * default credentials dir (~/.google_workspace_mcp/credentials), the files the
 * apinj bridge reads. Empty when none exist.
 */
export function gmailTokenFiles(env: NodeJS.ProcessEnv = process.env): string[] {
  for (const key of ["MACSUB_GMAIL_TOKEN_FILE", "APINJ_GMAIL_TOKEN_FILE"]) {
    const v = env[key];
    if (typeof v === "string" && v.trim() !== "") {
      return [...new Set(v.split(delimiter).map((f) => f.trim()).filter(Boolean))];
    }
  }
  const dir = join(env.HOME ?? homedir(), ".google_workspace_mcp", "credentials");
  try {
    return readdirSync(dir)
      .filter((f) => /^[^@/]+@[^@/]+\.json$/.test(f)) // one "<address>.json" per inbox; skips oauth_states.json
      .sort()
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

function b64urlDecode(s: string): string | null {
  try {
    const bytes = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    const out = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/gi, "&")
    .replace(/&#x3d;|&#61;/gi, "=")
    .replace(/&#x3a;|&#58;/gi, ":")
    .replace(/&quot;/gi, '"');
}

function bodies(p: Part, out: string[] = []): string[] {
  if ((p.mimeType === "text/html" || p.mimeType === "text/plain") && p.body?.data) {
    const t = b64urlDecode(p.body.data);
    if (t !== null) out.push(t);
  }
  for (const c of p.parts ?? []) bodies(c, out);
  return out;
}

/**
 * The magic link in a mail body that belongs to `email`, or null. The fragment's
 * second part is the account address, base64url-encoded; a link for another
 * address (the other inbox's account) is never returned.
 */
export function magicLinkFor(body: string, email: string): string | null {
  const want = email.trim().toLowerCase();
  for (const m of decodeEntities(body).matchAll(LINK_RX)) {
    const url = m[0];
    const frag = url.slice(url.indexOf("#") + 1);
    const [nonce, encoded] = frag.split(":");
    if (!nonce || !encoded) continue;
    const addr = b64urlDecode(decodeURIComponent(encoded));
    if (addr !== null && addr.trim().toLowerCase() === want) return url;
  }
  return null;
}

function parseExpiry(s: string | undefined): number {
  if (!s) return 0;
  const t = Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(s) ? s : s + "Z");
  return Number.isFinite(t) ? t : 0;
}

export class MailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MailError";
  }
}

export function gmailMagicLinkSource(
  opts: { files?: string[]; fetch?: typeof fetch; now?: () => number; env?: NodeJS.ProcessEnv } = {},
): MagicLinkSource | null {
  const files = opts.files ?? gmailTokenFiles(opts.env);
  if (files.length === 0) return null;
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? (() => Date.now());
  const cache = new Map<string, { token: string; expiry: number }>();

  async function req(url: string, init?: RequestInit): Promise<unknown> {
    let res: Response;
    try {
      res = await doFetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
    } catch {
      throw new MailError("Gmail request failed");
    }
    if (!res.ok) throw new MailError(`Gmail request failed (HTTP ${res.status})`);
    return res.json();
  }

  async function accessToken(file: string): Promise<string> {
    const cached = cache.get(file);
    if (cached && cached.expiry - now() > 60_000) return cached.token;
    let tf: TokenFile;
    try {
      tf = JSON.parse(readFileSync(file, "utf8")) as TokenFile;
    } catch {
      throw new MailError("a Gmail token file is missing or unreadable");
    }
    const fileExpiry = parseExpiry(tf.expiry);
    if (tf.token && fileExpiry - now() > 60_000) {
      cache.set(file, { token: tf.token, expiry: fileExpiry });
      return tf.token;
    }
    if (!tf.refresh_token || !tf.client_id || !tf.client_secret) {
      throw new MailError("a Gmail token file has no refresh token");
    }
    const j = (await req(tf.token_uri || "https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tf.refresh_token,
        client_id: tf.client_id,
        client_secret: tf.client_secret,
      }).toString(),
    })) as { access_token?: string; expires_in?: number };
    if (!j?.access_token) throw new MailError("Gmail token refresh returned no access token");
    const fresh = { token: j.access_token, expiry: now() + (Number(j.expires_in) || 3600) * 1000 };
    cache.set(file, fresh);
    return fresh.token;
  }

  async function newestIn(file: string, email: string, sinceMs: number): Promise<{ at: number; url: string } | null> {
    const headers = { authorization: `Bearer ${await accessToken(file)}` };
    const q = encodeURIComponent(`${QUERY_FROM} after:${Math.floor(sinceMs / 1000) - 1} newer_than:1d`);
    const list = (await req(`${API}?q=${q}&maxResults=10`, { headers })) as { messages?: { id: string }[] };
    let best: { at: number; url: string } | null = null;
    for (const m of list.messages ?? []) {
      const msg = (await req(`${API}/${encodeURIComponent(m.id)}?format=full`, { headers })) as {
        internalDate?: string;
        payload?: Part;
      };
      const at = Number(msg.internalDate);
      if (!Number.isFinite(at) || at < sinceMs) continue;
      if (best && at <= best.at) continue;
      for (const body of bodies(msg.payload ?? {})) {
        const url = magicLinkFor(body, email);
        if (url) {
          best = { at, url };
          break;
        }
      }
    }
    return best;
  }

  return {
    describe: `${files.length} Gmail inbox${files.length === 1 ? "" : "es"}`,
    async find(email: string, sinceMs: number): Promise<string | null> {
      const results = await Promise.allSettled(files.map((f) => newestIn(f, email, sinceMs)));
      const hits = results.flatMap((r) => (r.status === "fulfilled" && r.value ? [r.value] : []));
      if (hits.length === 0) {
        const failed = results.flatMap((r, i) => (r.status === "rejected" ? [{ file: files[i]!, reason: r.reason }] : []));
        if (failed.length === results.length) {
          const e = (results[0] as PromiseRejectedResult).reason;
          throw e instanceof MailError ? e : new MailError("Gmail request failed");
        }
        if (failed.length > 0) {
          const f = failed[0]!;
          const why = f.reason instanceof MailError ? f.reason.message : "Gmail request failed";
          throw new MailError(`${basename(f.file)}: ${why}`);
        }
      }
      hits.sort((a, b) => b.at - a.at);
      return hits[0]?.url ?? null;
    },
  };
}
