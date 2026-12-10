/** Whose Codex login a record holds, read from its own tokens (no network):
 * the id_token's `email` claim and, under "https://api.openai.com/auth",
 * chatgpt_account_id and chatgpt_plan_type. The signature is not checked:
 * macsub only labels and matches logins it already holds. */

import type { CodexAuth } from "./store.js";

export interface CodexIdentity {
  email: string;
  /** ChatGPT account (workspace) id: one email can belong to several */
  accountId: string;
  /** "plus", "pro", "team", ... when the token says */
  plan: string | null;
}

const AUTH_CLAIM = "https://api.openai.com/auth";
const PROFILE_CLAIM = "https://api.openai.com/profile";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/** a JWT's claims, or null when it isn't one */
export function decodeJwt(token: unknown): Obj | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    return isObj(claims) ? claims : null;
  } catch {
    return null;
  }
}

export function tokensOf(auth: CodexAuth | null | undefined): Obj | null {
  return auth && isObj(auth.tokens) ? auth.tokens : null;
}

/** a ChatGPT login with a refresh token (an API-key setup is not one) */
export function hasLogin(auth: CodexAuth | null | undefined): boolean {
  return str(tokensOf(auth)?.refresh_token) !== null;
}

export function identityOf(auth: CodexAuth | null | undefined): CodexIdentity | null {
  const t = tokensOf(auth);
  if (!t) return null;
  const id = decodeJwt(t.id_token);
  const access = decodeJwt(t.access_token);
  const idAuth = isObj(id?.[AUTH_CLAIM]) ? (id![AUTH_CLAIM] as Obj) : {};
  const accAuth = isObj(access?.[AUTH_CLAIM]) ? (access![AUTH_CLAIM] as Obj) : {};
  const profile = isObj(access?.[PROFILE_CLAIM]) ? (access![PROFILE_CLAIM] as Obj) : {};
  const email = str(id?.email) ?? str(profile.email);
  const accountId = str(idAuth.chatgpt_account_id) ?? str(accAuth.chatgpt_account_id) ?? str(t.account_id);
  if (!email || !accountId) return null;
  return { email, accountId, plan: str(idAuth.chatgpt_plan_type) ?? str(accAuth.chatgpt_plan_type) };
}

/** the access token's expiry (epoch ms), or null */
export function accessExpiry(auth: CodexAuth | null | undefined): number | null {
  const exp = decodeJwt(tokensOf(auth)?.access_token)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null;
}

export function accessToken(auth: CodexAuth | null | undefined): string | null {
  return str(tokensOf(auth)?.access_token);
}

export function refreshToken(auth: CodexAuth | null | undefined): string | null {
  return str(tokensOf(auth)?.refresh_token);
}

/** the same tokens (Codex rotates them on every refresh) */
export function sameLogin(a: CodexAuth | null | undefined, b: CodexAuth | null | undefined): boolean {
  const x = tokensOf(a);
  const y = tokensOf(b);
  return !!x && !!y && x.refresh_token === y.refresh_token && x.access_token === y.access_token && x.account_id === y.account_id;
}

export function sameIdentity(a: CodexIdentity | null, b: CodexIdentity | null): boolean {
  return !!a && !!b && a.accountId === b.accountId && a.email.toLowerCase() === b.email.toLowerCase();
}

export function describe(id: CodexIdentity | null): string {
  if (!id) return "unknown account";
  return id.plan ? `${id.email} (${id.plan})` : id.email;
}
