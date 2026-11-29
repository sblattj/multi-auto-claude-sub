/**
 * The L3 browser auto-login agent (SPEC §6). Attach-only CDP: discovers the
 * debug endpoint, opens its OWN tab at the authorize URL, and drives Anthropic's
 * focus-gated OAuth page with focus emulation + trusted clicks (technique from
 * sblattj/cdp-toolkit focus-emulation.ts — see ../cdp/focus.ts). Every exit path
 * closes the tab it created and disables emulation; never logs tokens.
 */
import http from "node:http";
import type { LoginAgentOptions, LoginAgentResult } from "../types.js";
import { CdpConnection, discoverBase, evalInPage, type CdpSender } from "./connection.js";
import {
  CODE_FIELD_EXPR,
  CONTINUE_BUTTON_EXPR,
  EMAIL_FIELD_EXPR,
  PAGE_CLASSIFIER_EXPR,
  PASSWORD_FIELD_EXPR,
  parseClassification,
} from "./classify.js";
import { LINK_PAGE_EXPR, parseLinkPage } from "./magiclink.js";
import { trustedClick, withFocusEmulation } from "./focus.js";
import { focusAndType } from "./fill.js";
import { redact } from "../util/log.js";

/** Handle to the localhost OAuth callback listener owned by the caller/agent. */
export interface CallbackHandle {
  /** resolves {code,state} once the redirect lands on the local listener */
  done: Promise<{ code: string; state: string }>;
  close(): void;
}

/** What runLoginAgent needs from a connection (CdpConnection or a test stub). */
export interface AgentConn extends CdpSender {
  newTab(url: string): Promise<{ targetId: string }>;
  closeTab(targetId: string): Promise<void>;
  /** route page commands to one of our tabs again (after a side tab) */
  useTab(targetId: string): void;
  /** open later tabs in a fresh cookie-less browser context (opts.isolated) */
  isolate?(): Promise<void>;
  disposeIsolation?(): Promise<void>;
  close(): void;
}

/** Injection points for tests: conn, discovery, listener, notifications. */
export interface LoginAgentDeps {
  conn?: AgentConn;
  discoverBase?: () => Promise<string | null>;
  startCallbackListener?: () => CallbackHandle | Promise<CallbackHandle>;
  onNotify?: (msg: string) => void;
}

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_MS = 500;
/** Min gap between repeating the same page action (page may lag after a click). */
const ACTION_COOLDOWN_MS = 3_000;
/**
 * Fail fast once the agent has filled a field and the page still shows that
 * same field this long afterwards: the submit is not landing, and waiting out
 * the whole login timeout (12 min in one real run) only hides that.
 */
export const DEFAULT_STALL_MS = 60_000;
/** With a mail reader: give up when no sign-in mail arrived this long after the page asked for it. */
export const DEFAULT_MAIL_WAIT_MS = 120_000;
/** Gap between inbox reads while waiting for the sign-in mail. */
export const MAIL_POLL_MS = 4_000;
/** How long the magic-link tab may take to show a code or sign in. */
export const LINK_PAGE_WAIT_MS = 45_000;
/** The link page's server-rendered default is its error view; trust "invalid" only after this. */
const LINK_INVALID_GRACE_MS = 10_000;
/** Mail clocks and ours differ a little: accept a mail this much older than the email submit. */
/** with a mail reader: how long the code box may lag the "check your email" text before a human is asked */
export const CODE_FIELD_GRACE_MS = 10_000;
const MAIL_CLOCK_SKEW_MS = 15_000;

/**
 * Default localhost callback listener: binds 127.0.0.1 on the port named in the
 * authorize URL's redirect_uri (ephemeral if absent/unparseable), resolves
 * {code,state} on GET /callback?code=&state=.
 */
export function startLocalCallbackListener(authorizeUrl: string): CallbackHandle {
  let port = 0;
  try {
    const redirect = new URL(authorizeUrl).searchParams.get("redirect_uri");
    if (redirect) {
      const u = new URL(redirect);
      if (u.hostname === "localhost" || u.hostname === "127.0.0.1") port = Number(u.port) || 0;
    }
  } catch {
    /* fall through to ephemeral */
  }
  let settled = false;
  let resolveDone: (v: { code: string; state: string }) => void = () => {};
  let rejectDone: (e: Error) => void = () => {};
  const done = new Promise<{ code: string; state: string }>((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname !== "/callback") {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      "<!doctype html><html><body><h1>macsub: login captured — you can close this tab</h1></body></html>",
    );
    const code = u.searchParams.get("code") ?? "";
    const state = u.searchParams.get("state") ?? "";
    if (!settled && code) {
      settled = true;
      resolveDone({ code, state });
    }
  });
  server.on("error", (e) => {
    if (!settled) {
      settled = true;
      rejectDone(e);
    }
  });
  server.listen(port, "127.0.0.1");
  return { done, close: () => server.close() };
}

function safeDetail(e: unknown): string {
  return redact(e instanceof Error ? e.message : String(e));
}

/** Drop every occurrence of the sign-in link, its parts and the code from a message. */
function scrub(msg: string, secrets: string[]): string {
  let out = msg;
  for (const s of secrets) if (s.length >= 4) out = out.split(s).join("<redacted>");
  return out;
}

async function raceCallback(
  done: Promise<{ code: string; state: string }>,
  ms: number,
): Promise<{ code: string; state: string } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      done,
      new Promise<null>((r) => {
        timer = setTimeout(() => r(null), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Click the email/password form's submit. Returns why it did not, or null once clicked. */
async function clickContinue(conn: CdpSender): Promise<string | null> {
  const raw = await evalInPage(conn, CONTINUE_BUTTON_EXPR);
  if (
    typeof raw !== "object" ||
    raw === null ||
    (raw as Record<string, unknown>).disabled === true
  ) {
    return raw === null || typeof raw !== "object" ? "no submit button found" : "submit button disabled";
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.x !== "number" || typeof r.y !== "number") return "submit button has no position";
  await trustedClick(conn, { x: r.x, y: r.y });
  return null;
}

type LinkOutcome = { kind: "code"; code: string } | { kind: "signed-in" } | { kind: "manual"; reason: string };

/**
 * Open the emailed magic link in our own background tab, read what it shows,
 * and close it again. The code (or a sign-in done in that tab) is the outcome;
 * the link and the code are never logged or put in a reason. Page commands are
 * routed back to the login tab before returning, on every path.
 */
async function followMagicLink(
  conn: AgentConn,
  url: string,
  loginTab: string,
  pollMs: number,
  waitMs: number,
): Promise<LinkOutcome> {
  let side: { targetId: string } | null = null;
  try {
    side = await conn.newTab(url);
    const opened = Date.now();
    let lastClick = 0;
    let last = "waiting";
    return await withFocusEmulation(conn, async (): Promise<LinkOutcome> => {
      while (Date.now() - opened < waitMs) {
        const st = parseLinkPage(await evalInPage(conn, LINK_PAGE_EXPR));
        last = st.state === "invalid" ? `invalid (${st.picture})` : st.state;
        switch (st.state) {
          case "code":
            return { kind: "code", code: st.code };
          case "left":
            return { kind: "signed-in" };
          case "second-factor":
            return { kind: "manual", reason: "the sign-in link page asks for a second factor" };
          case "invalid":
            if (Date.now() - opened >= Math.min(LINK_INVALID_GRACE_MS, waitMs / 2)) {
              return { kind: "manual", reason: `the sign-in link page could not use the link (${st.picture || "error view"})` };
            }
            break;
          case "confirm":
            if (!st.disabled && st.x !== undefined && st.y !== undefined && Date.now() - lastClick >= ACTION_COOLDOWN_MS) {
              lastClick = Date.now();
              await trustedClick(conn, { x: st.x, y: st.y });
            }
            break;
          default:
            break;
        }
        await new Promise((r) => setTimeout(r, Math.max(pollMs, Math.min(250, waitMs / 20))));
      }
      return {
        kind: "manual",
        reason: `the sign-in link page showed no code and did not sign in within ${Math.round(waitMs / 1000)}s (last: ${last})`,
      };
    });
  } finally {
    if (side) await conn.closeTab(side.targetId).catch(() => {});
    conn.useTab(loginTab);
  }
}

async function driveLoop(
  conn: AgentConn,
  listener: CallbackHandle,
  opts: LoginAgentOptions,
  cfg: {
    timeoutMs: number;
    otpTimeoutMs: number;
    pollMs: number;
    stallMs: number;
    mailWaitMs: number;
    mailPollMs: number;
    linkPageWaitMs: number;
    codeFieldGraceMs: number;
    expectedState: string | null;
    authorizeUrl: string;
    loginTab: string;
    notify: (m: string) => void;
  },
): Promise<LoginAgentResult> {
  const start = Date.now();
  let deadline = start + cfg.timeoutMs;
  const lastActed = new Map<string, number>();
  const canAct = (k: string): boolean => {
    const t = lastActed.get(k);
    return t === undefined || Date.now() - t >= ACTION_COOLDOWN_MS;
  };
  let lastState = "unknown";
  let humanNotified = false; // told a person to enter the emailed code
  let mailAnnounced = false; // said macsub reads the sign-in mail itself
  let pwNotified = false;
  /** the field we last filled, when we first filled it, and why its submit missed */
  type FilledKind = "email-field" | "password-field" | "otp-wait";
  let filled: { kind: FilledKind; at: number; submit: string | null } | null = null;
  const firstFilledAt = (kind: FilledKind): number => {
    const f = filled as { kind: string; at: number } | null;
    return f !== null && f.kind === kind ? f.at : Date.now();
  };
  /** when we submitted the email: the sign-in mail must be newer than this */
  let emailSubmittedAt: number | null = null;
  const mail = opts.magicLink ?? null;
  let otpSeenAt: number | null = null;
  let lastMailRead = 0;
  let mailError: string | null = null;
  const usedLinks = new Set<string>();
  let codeEntered = false;

  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { success: false, stage: "timeout", detail: `no authorization after ${deadline - start}ms (last page state: ${lastState})` };
    }
    let cb: { code: string; state: string } | null;
    try {
      cb = await raceCallback(listener.done, Math.min(cfg.pollMs, remaining));
    } catch (e) {
      // keep the page state: it is the only clue to where the login stalled
      return { success: false, stage: "error", detail: `callback listener failed: ${safeDetail(e)} (last page state: ${lastState})` };
    }
    if (cb) {
      if (cfg.expectedState !== null && cb.state !== cfg.expectedState) {
        return { success: false, stage: "error", detail: "callback state mismatch — login aborted without exchanging code" };
      }
      return { success: true, stage: "authorized", callback: { code: cb.code, state: cb.state } };
    }

    const cls = parseClassification(await evalInPage(conn, PAGE_CLASSIFIER_EXPR));
    lastState = cls.where ? `${cls.kind} at ${cls.where}` : cls.kind;
    if (filled && cls.kind !== filled.kind) filled = null; // the page moved on
    if (filled && Date.now() - filled.at >= cfg.stallMs) {
      const field = filled.kind === "email-field" ? "email" : filled.kind === "password-field" ? "password" : "verification code";
      return {
        success: false,
        stage: "stuck",
        detail:
          `filled the ${field} field but the page did not move on within ${Math.round(cfg.stallMs / 1000)}s` +
          ` (${filled.submit ?? "submit was clicked"}; last page state: ${lastState})`,
      };
    }
    switch (cls.kind) {
      case "authorize-button": {
        // clickFocusGated semantics: keep polling while disabled; trusted-click once enabled.
        if (cls.disabled !== true && typeof cls.x === "number" && typeof cls.y === "number" && canAct("authorize")) {
          lastActed.set("authorize", Date.now());
          await trustedClick(conn, { x: cls.x, y: cls.y });
        }
        break;
      }
      case "email-field": {
        if (canAct("email")) {
          lastActed.set("email", Date.now());
          await focusAndType(conn, EMAIL_FIELD_EXPR, opts.email);
          const missed = await clickContinue(conn);
          filled = { kind: "email-field", at: firstFilledAt("email-field"), submit: missed };
          emailSubmittedAt ??= Date.now();
        }
        break;
      }
      case "password-field": {
        if (opts.password !== undefined && opts.password !== "") {
          if (canAct("password")) {
            lastActed.set("password", Date.now());
            await focusAndType(conn, PASSWORD_FIELD_EXPR, opts.password);
            const missed = await clickContinue(conn);
            filled = { kind: "password-field", at: firstFilledAt("password-field"), submit: missed };
          }
        } else if (!pwNotified) {
          pwNotified = true;
          cfg.notify("macsub: password needed — type it in the browser window (login page is waiting)");
        }
        break;
      }
      case "otp-wait": {
        otpSeenAt ??= Date.now();
        if (mail === null || cls.codeField !== true) {
          // With a mail reader, the code box usually renders a poll or two after the
          // "check your email" text: wait for it quietly, and only hand over to a
          // human when it never shows (a page shape the reader can't finish).
          const fieldPending = mail !== null && Date.now() - otpSeenAt < cfg.codeFieldGraceMs;
          if (!humanNotified && !mailAnnounced && !fieldPending) {
            humanNotified = true;
            // a human now has to fetch the code from their inbox: give them room
            deadline = Math.max(deadline, Date.now() + cfg.otpTimeoutMs);
            const mins = Math.round((deadline - Date.now()) / 60_000);
            cfg.notify(
              `macsub: one-time code required — check your email and enter it in the browser window` +
                (mins >= 1 ? ` (waiting up to ${mins} min)` : "") +
                (mail === null
                  ? "; set MACSUB_GMAIL_TOKEN_FILE to let macsub read the sign-in email itself"
                  : ""),
            );
          }
          break;
        }
        if (codeEntered) break; // the stall check above reports a code that did not take
        if (!mailAnnounced) {
          mailAnnounced = true;
          deadline = Math.max(deadline, Date.now() + cfg.mailWaitMs + cfg.linkPageWaitMs + cfg.stallMs);
          cfg.notify(`macsub: claude.ai emailed a sign-in link — reading it from ${mail.describe}`);
        }
        if (Date.now() - otpSeenAt >= cfg.mailWaitMs) {
          return {
            success: false,
            stage: "needs-manual",
            detail:
              `no claude.ai sign-in email for this account arrived within ${Math.round(cfg.mailWaitMs / 1000)}s` +
              ` (read ${mail.describe}${mailError ? `; last error: ${mailError}` : ""}); enter the code by hand or run the login again`,
          };
        }
        if (Date.now() - lastMailRead < cfg.mailPollMs) break;
        lastMailRead = Date.now();
        let link: string | null = null;
        try {
          link = await mail.find(opts.email, (emailSubmittedAt ?? otpSeenAt) - MAIL_CLOCK_SKEW_MS);
          mailError = null;
        } catch (e) {
          mailError = safeDetail(e);
        }
        if (link !== null && !usedLinks.has(link)) {
          usedLinks.add(link);
          const secrets = [link, ...link.slice(link.indexOf("#") + 1).split(":")];
          let out: LinkOutcome;
          try {
            out = await followMagicLink(conn, link, cfg.loginTab, cfg.pollMs, cfg.linkPageWaitMs);
          } catch (e) {
            return { success: false, stage: "needs-manual", detail: `opening the sign-in link failed: ${scrub(safeDetail(e), secrets)}` };
          }
          link = null;
          if (out.kind === "manual") {
            return { success: false, stage: "needs-manual", detail: `${out.reason} (last page state: ${lastState})` };
          }
          if (out.kind === "signed-in") {
            // the link signed this browser in; start the authorize page over, now logged in
            await conn.send("Page.navigate", { url: cfg.authorizeUrl });
            break;
          }
          let code = out.code;
          try {
            await focusAndType(conn, CODE_FIELD_EXPR, code);
          } catch (e) {
            return { success: false, stage: "needs-manual", detail: `typing the verification code failed: ${scrub(safeDetail(e), [code])}` };
          } finally {
            code = "";
          }
          const missed = await clickContinue(conn);
          filled = { kind: "otp-wait", at: Date.now(), submit: missed };
          codeEntered = true;
          break;
        }
        break;
      }
      default:
        break; // 'callback' → listener will capture it; 'unknown' → keep polling
    }
  }
}

/**
 * Best-effort read of the HttpOnly claude.ai `sessionKey` cookie over CDP
 * (document.cookie cannot see it). Any failure or absence yields undefined.
 */
async function readSessionKey(conn: CdpSender): Promise<string | undefined> {
  try {
    const res = await conn.send<{ cookies?: Array<{ name?: unknown; value?: unknown }> }>("Network.getCookies", {
      urls: ["https://claude.ai"],
    });
    const hit = res?.cookies?.find((c) => c.name === "sessionKey" && typeof c.value === "string" && c.value !== "");
    return hit === undefined ? undefined : (hit.value as string);
  } catch {
    return undefined;
  }
}

/**
 * Drive the OAuth login in a background tab. Returns {success:false, stage:'no-chrome'}
 * when no debug endpoint is found; always closes its own tab, disables focus
 * emulation, and stops the callback listener — including on error paths.
 */
export async function runLoginAgent(
  authorizeUrl: string,
  opts: LoginAgentOptions,
  deps: LoginAgentDeps = {},
): Promise<LoginAgentResult> {
  const notify = deps.onNotify ?? opts.onNotify ?? (() => {});
  let listener: CallbackHandle;
  try {
    listener = await (deps.startCallbackListener?.() ?? startLocalCallbackListener(authorizeUrl));
  } catch (e) {
    return { success: false, stage: "error", detail: safeDetail(e) };
  }
  try {
    let conn: AgentConn | null = deps.conn ?? null;
    const ownedConn = conn === null;
    if (!conn) {
      const base = await (deps.discoverBase ?? discoverBase)();
      if (base === null) {
        return {
          success: false,
          stage: "no-chrome",
          detail: "no Chrome DevTools endpoint (CDP_BASE unset; probed 127.0.0.1:9222,9223,9224)",
        };
      }
      conn = await CdpConnection.open(base);
    }
    let tab: { targetId: string } | null = null;
    let isolated = false;
    try {
      if (opts.isolated) {
        if (!conn.isolate) {
          return { success: false, stage: "error", detail: "this connection cannot open an isolated browser context" };
        }
        try {
          await conn.isolate();
          isolated = true;
        } catch (e) {
          // never fall back to the profile: that is the state isolation exists to avoid
          return { success: false, stage: "error", detail: `could not open an isolated browser context: ${safeDetail(e)}` };
        }
      }
      tab = await conn.newTab(authorizeUrl);
      const loginTab = tab.targetId;
      let expectedState: string | null = null;
      try {
        expectedState = new URL(authorizeUrl).searchParams.get("state");
      } catch {
        expectedState = null;
      }
      const driven = await withFocusEmulation(conn, () =>
        driveLoop(conn!, listener, opts, {
          timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          otpTimeoutMs: opts.otpTimeoutMs ?? 0,
          pollMs: opts.pollMs ?? DEFAULT_POLL_MS,
          stallMs: opts.stallMs ?? DEFAULT_STALL_MS,
          mailWaitMs: opts.mailWaitMs ?? DEFAULT_MAIL_WAIT_MS,
          mailPollMs: opts.mailPollMs ?? MAIL_POLL_MS,
          linkPageWaitMs: opts.linkPageWaitMs ?? LINK_PAGE_WAIT_MS,
          codeFieldGraceMs: opts.codeFieldGraceMs ?? CODE_FIELD_GRACE_MS,
          expectedState,
          authorizeUrl,
          loginTab,
          notify,
        }),
      );
      if (driven.success) {
        const sessionKey = await readSessionKey(conn);
        if (sessionKey !== undefined) return { ...driven, sessionKey };
      }
      return driven;
    } finally {
      if (tab) {
        try {
          await conn.closeTab(tab.targetId);
        } catch {
          /* cleanup is best-effort; never mask the real result */
        }
      }
      if (isolated) {
        try {
          await conn.disposeIsolation?.();
        } catch {
          /* best effort; disposeOnDetach drops it when the connection closes */
        }
      }
      if (ownedConn && conn) conn.close();
    }
  } catch (e) {
    return { success: false, stage: "error", detail: safeDetail(e) };
  } finally {
    try {
      listener.close();
    } catch {
      /* best effort */
    }
  }
}
