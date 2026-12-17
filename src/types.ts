/** Shared contracts for multi-auto-claude-sub. This file is the single source
 * of truth for cross-module types. Seats must code against these, not redeclare. */

export interface ClaudeAiOauth {
  accessToken: string;
  refreshToken: string;
  /** epoch ms - access token expiry */
  expiresAt: number;
  /** epoch ms - refresh token expiry; past this, only re-login works */
  refreshTokenExpiresAt: number;
  scopes?: string[];
  [k: string]: unknown;
}

export interface CredentialBlob {
  claudeAiOauth: ClaudeAiOauth;
}

export interface OauthAccount {
  emailAddress: string;
  accountUuid: string;
  organizationUuid: string;
  organizationName?: string;
  [k: string]: unknown;
}

export interface WebSession {
  /** claude.ai `sessionKey` cookie value (prefix sk-ant-) */
  sessionKey: string;
  savedAt: number;
  /** true when claude.ai rejected it as too stale for OAuth elevation */
  stale?: boolean;
}

export interface AccountRecord {
  name: string;
  credential: CredentialBlob;
  oauthAccount: OauthAccount;
  webSession?: WebSession;
  savedAt: number;
  lastRefreshedAt?: number;
}

export type SwapOutcome =
  | "swapped"
  | "swapped-with-warnings"
  | "failed-keychain-push"
  | "failed-unknown-account"
  | "failed-active-state-unreadable"
  | "failed-live-account-mismatch"; // live login is not the active record's account and not uniquely vaulted

export interface SwapResult {
  outcome: SwapOutcome;
  from: string | null;
  to: string;
  warnings: string[];
  detail?: string;
  /** live Claude Code sessions this swap did not reach: their own environment
   *  holds a credential variable that Claude Code reads before the keychain */
  notMoved?: { pid: number; vars: string[] }[];
}

export type HealthLevel =
  | "fresh" // access token valid
  | "refreshed" // refresh flow succeeded
  | "needs-web-session" // refresh dead, but a webSession cookie exists to try
  | "needs-browser-login" // must run the CDP login agent
  | "needs-manual-login"; // everything failed; print manual instructions

export interface HealthResult {
  level: HealthLevel;
  credential?: CredentialBlob;
  detail?: string;
}

export interface Vault {
  list(): Promise<AccountRecord[]>;
  get(name: string): Promise<AccountRecord | null>;
  save(rec: AccountRecord): Promise<void>;
  remove(name: string): Promise<void>;
  /** name of the account the tool believes is active, or null */
  activeAccount(): Promise<string | null>;
  setActive(name: string | null): Promise<void>;
}

/** The live "logged in as" state that Claude Code itself reads/writes. */
export interface ActiveState {
  platform(): NodeJS.Platform;
  /** keychain (macOS, authoritative) or .credentials.json (linux/win) */
  readCredential(): Promise<CredentialBlob | null>;
  /** On macOS: delete-all-then-add keychain item; mirror file write. Throws on failure. */
  writeCredential(blob: CredentialBlob): Promise<void>;
  readOauthAccount(): Promise<OauthAccount | null>;
  /** read-modify-write of ONLY the account-bound keys into the live config; never replaces other keys */
  mergeOauthAccount(acc: OauthAccount): Promise<void>;
  /** read-modify-write: set `approvedAccountMoves[key] = true` for each key in
   *  the live config, keeping every other key; optional for test fakes */
  approveAccountMoves?(keys: string[]): Promise<void>;
}

export type LoginAgentStage =
  | "authorized"
  | "otp-wait"
  | "password-required"
  | "timeout"
  | "stuck" // we filled a field and submitted, but the page never moved on
  | "needs-manual" // the emailed sign-in step could not be finished unattended (detail says why)
  | "no-chrome"
  | "callback-captured"
  | "error";

export interface LoginAgentResult {
  success: boolean;
  stage: LoginAgentStage;
  detail?: string;
  /** authorization code + state captured from the localhost callback, if we got that far */
  callback?: { code: string; state: string };
  /** claude.ai sessionKey cookie read from the browser after a successful login (best-effort; secret, never log) */
  sessionKey?: string;
}

export interface LoginAgentOptions {
  timeoutMs?: number;
  /** once the page asks for an emailed one-time code, wait at least this long from then */
  otpTimeoutMs?: number;
  pollMs?: number;
  /** give up (stage "stuck") once a filled field is still showing this long after its submit */
  stallMs?: number;
  /** account email for the login form */
  email: string;
  /** ONLY set when the user opted into storing it (OS keychain); never persist in vault files */
  password?: string;
  onNotify?: (msg: string) => void;
  /** reads claude.ai's sign-in email; null/absent = a human finishes the email step */
  magicLink?: MagicLinkSource | null;
  /** with a magicLink source: give up (stage "needs-manual") when no sign-in mail arrived this long after the page asked */
  mailWaitMs?: number;
  /** gap between inbox reads (default 4s) */
  mailPollMs?: number;
  /** how long the magic-link tab may take to show a code or sign in (default 45s) */
  linkPageWaitMs?: number;
  /** with a magicLink source: how long the code box may lag the "check your email" text before a human is asked (default 10s) */
  codeFieldGraceMs?: number;
  /**
   * open the login (and magic-link) tabs in a fresh, cookie-less browser context
   * (Target.createBrowserContext), disposed afterwards: the browser profile's own
   * claude.ai session is never used or touched
   */
  isolated?: boolean;
}

/** Finds claude.ai's emailed sign-in link (src/mail/gmail.ts). Never logs the link. */
export interface MagicLinkSource {
  /** PII-free label for messages, e.g. "2 Gmail inboxes" */
  readonly describe: string;
  /** newest magic link for `email` in a mail that arrived at or after sinceMs; null when none yet. Throws fixed-text errors. */
  find(email: string, sinceMs: number): Promise<string | null>;
}
