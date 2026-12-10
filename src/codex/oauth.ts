/** ChatGPT token refresh, the request Codex CLI itself makes
 * (codex-rs/login/src/auth/manager.rs: REFRESH_TOKEN_URL, CLIENT_ID,
 * RefreshResponse; login/src/oauth/client.rs builds the JSON body). The
 * refresh token is single-use: the server returns a new one and refuses the
 * old one after (refresh_token_reused). So macsub only ever refreshes a saved
 * account that is NOT the live login; the live one belongs to Codex. */

import type { CodexAuth } from "./store.js";

export const CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";
export const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const TIMEOUT_MS = 45_000;

export interface CodexFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}
export interface CodexFetchResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}
export type CodexFetch = (url: string, init: CodexFetchInit) => Promise<CodexFetchResponse>;

export const defaultFetch: CodexFetch = (url, init) => globalThis.fetch(url, init);

export interface RefreshResponse {
  id_token?: string;
  access_token?: string;
  refresh_token?: string;
}

export class CodexRefreshError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
  ) {
    super(
      code === "refresh_token_reused"
        ? "the saved refresh token was already used (another copy of this login refreshed it); sign in again (macsub codex logout, codex login, macsub codex add <name>)"
        : code === "refresh_token_expired" || code === "refresh_token_invalidated"
          ? `the saved login has ended (${code}); sign in again (macsub codex logout, codex login, macsub codex add <name>)`
          : `token refresh failed (HTTP ${status}${code ? `, ${code}` : ""})`,
    );
    this.name = "CodexRefreshError";
  }
}

function errorCode(text: string): string | null {
  try {
    const j = JSON.parse(text) as { error?: unknown; code?: unknown };
    if (typeof j.error === "string") return j.error;
    if (j.error && typeof j.error === "object") {
      const c = (j.error as { code?: unknown }).code;
      if (typeof c === "string") return c;
    }
    if (typeof j.code === "string") return j.code;
  } catch {
    // not JSON
  }
  return null;
}

export async function refreshCodexTokens(refreshToken: string, fetchImpl: CodexFetch = defaultFetch): Promise<RefreshResponse> {
  const res = await fetchImpl(CODEX_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", client_id: CODEX_CLIENT_ID, refresh_token: refreshToken }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new CodexRefreshError(res.status, errorCode(text));
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error("token refresh response is not JSON");
  }
  const o = (j ?? {}) as Record<string, unknown>;
  const out: RefreshResponse = {};
  for (const k of ["id_token", "access_token", "refresh_token"] as const) if (typeof o[k] === "string") out[k] = o[k] as string;
  if (!out.access_token) throw new Error("token refresh response has no access_token");
  return out;
}

/** auth with the returned tokens in place (others kept) and last_refresh stamped, as Codex's persist_tokens does */
export function applyRefresh(auth: CodexAuth, r: RefreshResponse, now: number): CodexAuth {
  const tokens = { ...((auth.tokens as Record<string, unknown>) ?? {}) };
  for (const k of ["id_token", "access_token", "refresh_token"] as const) if (r[k]) tokens[k] = r[k];
  return { ...auth, tokens, last_refresh: new Date(now).toISOString() };
}
