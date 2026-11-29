/**
 * claude.ai's emailed sign-in step (v0.1.15): after the email submit the login
 * page shows "To continue, click the link sent to…" plus a verification-code box;
 * the mail holds only a magic link, and the page that link opens shows the code
 * (or, with a pending-login cookie, a "Continue as" button). Fixtures are the live
 * pages of 2026-11-28 with scripts stripped, run through the real expressions in
 * happy-dom; the agent tests drive runLoginAgent with a scripted connection.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window, type Element } from "happy-dom";
import { readFileSync } from "node:fs";
import { CODE_FIELD_EXPR, CONTINUE_BUTTON_EXPR, PAGE_CLASSIFIER_EXPR, parseClassification } from "../src/cdp/classify.js";
import { LINK_PAGE_EXPR, parseLinkPage } from "../src/cdp/magiclink.js";
import { runLoginAgent } from "../src/cdp/agent.js";
import { gmailMagicLinkSource, gmailTokenFiles, magicLinkFor } from "../src/mail/gmail.js";
import type { LoginAgentOptions, MagicLinkSource } from "../src/types.js";
import { ScriptedAgentConn, deferredCallback } from "./helpers.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

function load(html: string, url: string) {
  const window = new Window({ url });
  const document = window.document;
  document.body.innerHTML = html;
  const proto = Object.getPrototypeOf(document.body);
  let base = proto;
  while (base && !Object.prototype.hasOwnProperty.call(base, "getBoundingClientRect")) base = Object.getPrototypeOf(base);
  Object.defineProperty(base ?? proto, "getBoundingClientRect", {
    configurable: true,
    value(this: Element) {
      for (let n: Element | null = this; n; n = n.parentElement) {
        if (n.hasAttribute("hidden")) return { left: 0, top: 0, width: 0, height: 0 };
      }
      const all = Array.from(document.querySelectorAll("*"));
      return { left: 0, top: all.indexOf(this) * 10, width: 200, height: 10 };
    },
  });
  const topOf = (el: Element) => Array.from(document.querySelectorAll("*")).indexOf(el) * 10;
  const run = (expr: string, loc: unknown = window.location): unknown =>
    new Function("document", "location", "getComputedStyle", `return ${expr}`)(document, loc, window.getComputedStyle.bind(window));
  return { window, document, run, topOf };
}

// ---------- the login page's code step ----------

test("code form fixture: classifier reports otp-wait WITH a code box", async () => {
  const { window, run } = load(fixture("claude-login-code-form.html"), "https://claude.ai/login");
  const cls = parseClassification(run(PAGE_CLASSIFIER_EXPR));
  assert.equal(cls.kind, "otp-wait");
  assert.equal(cls.codeField, true, "v0.1.14 saw only the 'verification code' text and waited for a human");
  assert.equal((run(CODE_FIELD_EXPR) as Element).id, "code");
  await window.happyDOM.close();
});

test("code form fixture: CONTINUE_BUTTON_EXPR picks 'Verify email address', not a provider button", async () => {
  const { window, document, run, topOf } = load(fixture("claude-login-code-form.html"), "https://claude.ai/login");
  const verify = document.querySelector("[data-submit=code] button")!;
  assert.equal(verify.textContent, "Verify email address");
  const hit = run(CONTINUE_BUTTON_EXPR) as { y: number; disabled: boolean } | null;
  assert.notEqual(hit, null);
  assert.equal(hit!.y, topOf(verify) + 5);
  assert.equal(hit!.disabled, false);
  await window.happyDOM.close();
});

test("code form fixture: with the code form hidden there is no code box (plain otp text -> human wait)", async () => {
  const { window, document, run } = load(fixture("claude-login-code-form.html"), "https://claude.ai/login");
  document.querySelector("[data-form=code]")!.setAttribute("hidden", "");
  assert.equal(run(CODE_FIELD_EXPR), null);
  await window.happyDOM.close();
});

// ---------- the magic-link page ----------

const ML_URL = "https://claude.ai/magic-link#nonce:eW91QGV4YW1wbGUuY29t";

/** switch the fixture to a view the way the page's own script does (ml.js `S(picture, …)`) */
function view(document: Window["document"], picture: string, opts: { code?: string; action?: string; disabled?: boolean } = {}) {
  document.querySelector("[data-link-picture]")!.setAttribute("data-picture", picture);
  const code = document.querySelector("[data-link-code]")!;
  if (opts.code !== undefined) {
    code.textContent = opts.code;
    code.removeAttribute("hidden");
  }
  if (opts.action !== undefined) {
    document.querySelector("[data-link-actions]")!.innerHTML =
      `<cds-button variant="primary"${opts.disabled ? ' disabled=""' : ""}><button type="button">${opts.action}</button></cds-button>`;
  }
}

test("link page fixture: server default (error view) reads as invalid", async () => {
  const { window, run } = load(fixture("claude-magic-link-page.html"), ML_URL);
  assert.deepEqual(parseLinkPage(run(LINK_PAGE_EXPR)), { state: "invalid", picture: "linkInvalid" });
  await window.happyDOM.close();
});

test("link page fixture: code view -> the digits", async () => {
  const { window, document, run } = load(fixture("claude-magic-link-page.html"), ML_URL);
  view(document, "enterCode", { code: "424242", action: "Copy code" });
  assert.deepEqual(parseLinkPage(run(LINK_PAGE_EXPR)), { state: "code", code: "424242" });
  await window.happyDOM.close();
});

test("link page fixture: desktop-only enterCode view with no code -> waiting (never a false code)", async () => {
  const { window, document, run } = load(fixture("claude-magic-link-page.html"), ML_URL);
  view(document, "enterCode", { action: "Use a code instead" });
  assert.deepEqual(parseLinkPage(run(LINK_PAGE_EXPR)), { state: "waiting" });
  await window.happyDOM.close();
});

test("link page fixture: 'Continue as' view -> confirm with the button center; disabled until armed", async () => {
  const { window, document, run, topOf } = load(fixture("claude-magic-link-page.html"), ML_URL);
  view(document, "confirmSignIn", { action: "Continue as you@example.com", disabled: true });
  assert.equal((parseLinkPage(run(LINK_PAGE_EXPR)) as { disabled: boolean }).disabled, true);
  view(document, "confirmSignIn", { action: "Continue as you@example.com" });
  const btn = document.querySelector("[data-link-actions] button")!;
  assert.deepEqual(parseLinkPage(run(LINK_PAGE_EXPR)), { state: "confirm", x: 100, y: topOf(btn) + 5, disabled: false });
  await window.happyDOM.close();
});

test("link page fixture: waiting spinner, second factor, and a page that navigated away", async () => {
  const { window, document, run } = load(fixture("claude-magic-link-page.html"), ML_URL);
  document.querySelector('[data-link-view="waiting"]')!.removeAttribute("hidden");
  assert.deepEqual(parseLinkPage(run(LINK_PAGE_EXPR)), { state: "waiting" });
  document.querySelector('[data-link-view="waiting"]')!.setAttribute("hidden", "");
  document.querySelector('[data-link-view="second_factor"]')!.removeAttribute("hidden");
  assert.deepEqual(parseLinkPage(run(LINK_PAGE_EXPR)), { state: "second-factor" });
  assert.deepEqual(parseLinkPage(run(LINK_PAGE_EXPR, { host: "claude.ai", pathname: "/new" })), {
    state: "left",
    where: "claude.ai/new",
  });
  await window.happyDOM.close();
});

test("parseLinkPage: junk reads as waiting; a non-digit code is rejected", () => {
  assert.deepEqual(parseLinkPage(null), { state: "waiting" });
  assert.deepEqual(parseLinkPage({ state: "code", code: "12ab" }), { state: "waiting" });
  assert.deepEqual(parseLinkPage({ state: "nope" }), { state: "waiting" });
});

// ---------- the agent ----------

const AUTH_URL = "https://platform.claude.com/oauth/authorize?response_type=code&state=ST";
const LINK = "https://claude.ai/magic-link#n0nce:bWVAZXhhbXBsZS5jb20";
const CODE_PAGE = { kind: "otp-wait", codeField: true, x: 1, y: 2, where: "claude.ai/login" };

function opts(over: Partial<LoginAgentOptions> = {}): LoginAgentOptions {
  return { email: "me@example.com", timeoutMs: 4000, pollMs: 1, mailPollMs: 5, linkPageWaitMs: 400, ...over };
}

function source(answers: Array<string | null | Error>): MagicLinkSource & { calls: Array<{ email: string; since: number }> } {
  const calls: Array<{ email: string; since: number }> = [];
  return {
    describe: "2 Gmail inboxes",
    calls,
    async find(email, since) {
      calls.push({ email, since });
      const a = answers.length > 1 ? answers.shift()! : answers[0]!;
      if (a instanceof Error) throw a;
      return a;
    },
  };
}

test("agent: code page + sign-in mail -> opens the link in a side tab, types its code, clicks Verify, authorizes", async () => {
  const { handle, resolve } = deferredCallback();
  let typed = false;
  const conn = new ScriptedAgentConn({
    // login tab: classify; focusAndType(code) gates; Verify button
    // the mail is not there on the first read (the usual case): two code-page polls, then the fill
    script: [CODE_PAGE, CODE_PAGE, { ok: true }, { focused: true }, { ok: true }, { x: 7, y: 8, disabled: false }],
    repeatLast: true,
    side: [{ state: "waiting" }, { state: "code", code: "424242" }],
    onSend: (method, params) => {
      if (method === "Input.insertText") typed = true;
      if (typed && method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
        resolve({ code: "AUTHCODE", state: "ST" });
      }
    },
  });
  const mail = source([null, LINK]);
  const notes: string[] = [];
  const started = Date.now();
  const res = await runLoginAgent(AUTH_URL, opts({ magicLink: mail, mailPollMs: 0, onNotify: (m) => notes.push(m) }), {
    conn,
    startCallbackListener: () => handle,
  });
  assert.equal(res.success, true, JSON.stringify(res));
  assert.equal(res.stage, "authorized");
  assert.deepEqual(conn.newTabs, [AUTH_URL, LINK], "the link opened in our own second tab");
  assert.deepEqual(conn.closedTabs, ["T2", "T1"], "side tab closed first, login tab in the finally");
  assert.deepEqual(conn.usedTabs, ["T1"], "page commands routed back to the login tab");
  assert.deepEqual(conn.sendsOf("Input.insertText"), [{ text: "424242" }]);
  const lastEvalTab = conn.evalTabs.at(-1);
  assert.equal(lastEvalTab, "T1", "the Verify lookup ran on the login tab");
  assert.equal(mail.calls.length, 2, "read again after an empty inbox");
  assert.equal(mail.calls[0]!.email, "me@example.com");
  assert.ok(mail.calls[0]!.since <= started && mail.calls[0]!.since >= started - 20_000, "since = login start minus skew");
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /emailed a sign-in link .* 2 Gmail inboxes/);
  for (const n of notes) assert.doesNotMatch(n, /424242|n0nce|magic-link/);
});

test("agent: errors while opening the link or typing the code never carry the link, nonce or code", async () => {
  {
    const { handle } = deferredCallback();
    const conn = new ScriptedAgentConn({ script: [CODE_PAGE], repeatLast: true });
    const orig = conn.newTab.bind(conn);
    conn.newTab = async (url: string) => {
      if (url === LINK) throw new Error(`Target.createTarget: bad url ${LINK} (n0nce)`);
      return orig(url);
    };
    const res = await runLoginAgent(AUTH_URL, opts({ magicLink: source([LINK]) }), { conn, startCallbackListener: () => handle });
    assert.equal(res.stage, "needs-manual");
    assert.match(res.detail ?? "", /^opening the sign-in link failed: /);
    assert.doesNotMatch(res.detail ?? "", /n0nce|bWVAZXhhbXBsZS5jb20/);
  }
  {
    const { handle } = deferredCallback();
    const conn = new ScriptedAgentConn({
      script: [CODE_PAGE, new Error("Runtime.evaluate threw: SyntaxError near 424242")],
      repeatLast: true,
      side: [{ state: "code", code: "424242" }],
    });
    const res = await runLoginAgent(AUTH_URL, opts({ magicLink: source([LINK]) }), { conn, startCallbackListener: () => handle });
    assert.equal(res.stage, "needs-manual");
    assert.match(res.detail ?? "", /^typing the verification code failed: /);
    assert.doesNotMatch(res.detail ?? "", /424242/);
  }
});

test("agent: 'Continue as' link page -> trusted click there, then the login tab reloads the authorize URL", async () => {
  const { handle, resolve } = deferredCallback();
  const conn = new ScriptedAgentConn({
    script: [CODE_PAGE, { kind: "authorize-button", x: 3, y: 4, disabled: false }],
    repeatLast: true,
    side: [
      { state: "confirm", disabled: true },
      { state: "confirm", x: 50, y: 60, disabled: false },
      { state: "left", where: "claude.ai/new" },
    ],
    onSend: (method, params) => {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && params.x === 3) {
        resolve({ code: "AUTHCODE", state: "ST" });
      }
    },
  });
  const res = await runLoginAgent(AUTH_URL, opts({ magicLink: source([LINK]) }), {
    conn,
    startCallbackListener: () => handle,
  });
  assert.equal(res.success, true, JSON.stringify(res));
  const clicks = conn.sendsOf("Input.dispatchMouseEvent").filter((p) => p.type === "mousePressed");
  assert.deepEqual(
    clicks.map((p) => [p.x, p.y]),
    [
      [50, 60],
      [3, 4],
    ],
    "one click on Continue as (only once armed), then Authorize",
  );
  assert.deepEqual(conn.sendsOf("Page.navigate"), [{ url: AUTH_URL }]);
  assert.deepEqual(conn.closedTabs, ["T2", "T1"]);
  assert.equal(conn.sendsOf("Input.insertText").length, 0);
});

test("agent: no sign-in mail within mailWaitMs -> needs-manual with a clear reason, no side tab", async () => {
  const { handle } = deferredCallback();
  const conn = new ScriptedAgentConn({ script: [CODE_PAGE], repeatLast: true });
  const started = Date.now();
  const res = await runLoginAgent(AUTH_URL, opts({ magicLink: source([null]), mailWaitMs: 120 }), {
    conn,
    startCallbackListener: () => handle,
  });
  assert.equal(res.success, false);
  assert.equal(res.stage, "needs-manual");
  assert.equal(
    res.detail,
    "no claude.ai sign-in email for this account arrived within 0s (read 2 Gmail inboxes); enter the code by hand or run the login again",
  );
  assert.ok(Date.now() - started < 2000, "gave up at mailWaitMs, not timeoutMs");
  assert.deepEqual(conn.newTabs, [AUTH_URL]);
});

test("agent: mail reader errors are reported (fixed text) when the wait runs out", async () => {
  const { handle } = deferredCallback();
  const conn = new ScriptedAgentConn({ script: [CODE_PAGE], repeatLast: true });
  const res = await runLoginAgent(
    AUTH_URL,
    opts({ magicLink: source([new Error("Gmail request failed (HTTP 401)")]), mailWaitMs: 1500 }),
    { conn, startCallbackListener: () => handle },
  );
  assert.equal(res.stage, "needs-manual");
  assert.match(res.detail ?? "", /within 2s \(read 2 Gmail inboxes; last error: Gmail request failed \(HTTP 401\)\)/);
});

test("agent: link page never shows a code -> needs-manual naming the last link-page state, side tab closed", async () => {
  const { handle } = deferredCallback();
  const conn = new ScriptedAgentConn({ script: [CODE_PAGE], repeatLast: true, side: [{ state: "waiting" }] });
  const res = await runLoginAgent(AUTH_URL, opts({ magicLink: source([LINK]), linkPageWaitMs: 60 }), {
    conn,
    startCallbackListener: () => handle,
  });
  assert.equal(res.stage, "needs-manual");
  assert.match(res.detail ?? "", /showed no code and did not sign in within 0s \(last: waiting\)/);
  assert.doesNotMatch(res.detail ?? "", /n0nce|magic-link#/);
  assert.deepEqual(conn.closedTabs, ["T2", "T1"]);
});

test("agent: invalid link page after the grace period -> needs-manual", async () => {
  const { handle } = deferredCallback();
  const conn = new ScriptedAgentConn({
    script: [CODE_PAGE],
    repeatLast: true,
    side: [{ state: "invalid", picture: "linkInvalid" }],
  });
  const res = await runLoginAgent(AUTH_URL, opts({ magicLink: source([LINK]) }), {
    conn,
    startCallbackListener: () => handle,
  });
  assert.equal(res.stage, "needs-manual");
  assert.match(res.detail ?? "", /could not use the link \(linkInvalid\)/);
});

test("agent: a code that does not take -> stuck after stallMs, code never in the detail", async () => {
  const { handle } = deferredCallback();
  const conn = new ScriptedAgentConn({
    script: [CODE_PAGE, { ok: true }, { focused: true }, { ok: true }, { x: 7, y: 8, disabled: false }, CODE_PAGE],
    repeatLast: true,
    side: [{ state: "code", code: "424242" }],
  });
  const res = await runLoginAgent(AUTH_URL, opts({ magicLink: source([LINK]), stallMs: 80 }), {
    conn,
    startCallbackListener: () => handle,
  });
  assert.equal(res.stage, "stuck");
  assert.match(res.detail ?? "", /verification code/);
  assert.doesNotMatch(res.detail ?? "", /424242/);
});

test("agent: no mail source -> the human wait as before, with a hint how to enable the mail reader", async () => {
  const { handle } = deferredCallback();
  const conn = new ScriptedAgentConn({ script: [CODE_PAGE], repeatLast: true });
  const notes: string[] = [];
  const res = await runLoginAgent(AUTH_URL, opts({ timeoutMs: 100, onNotify: (m) => notes.push(m) }), {
    conn,
    startCallbackListener: () => handle,
  });
  assert.equal(res.stage, "timeout");
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /one-time code required.*MACSUB_GMAIL_TOKEN_FILE/);
});

// ---------- the Gmail reader ----------

const b64u = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const mailHtml = (addr: string, nonce = "abc123") =>
  `<a href="https://url8792.mail.anthropic.com/ls/click?upn=xyz">track</a>` +
  `<a href="https://claude.ai/magic-link#${nonce}:${b64u(addr)}" style="x">Sign in to Claude</a>`;

test("magicLinkFor: returns only the claude.ai link whose address matches; never the tracking link", () => {
  assert.equal(magicLinkFor(mailHtml("Me@Example.com"), "me@example.com"), `https://claude.ai/magic-link#abc123:${b64u("Me@Example.com")}`);
  assert.equal(magicLinkFor(mailHtml("other@example.com"), "me@example.com"), null);
  assert.equal(magicLinkFor(`<a href="https://claude.ai/magic-link#nocolon">x</a>`, "me@example.com"), null);
  assert.equal(magicLinkFor("no links here", "me@example.com"), null);
});

function gmailFetch(inboxes: Record<string, Array<{ id: string; at: number; html: string }>>) {
  const log: string[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    log.push(url);
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      const rt = new URLSearchParams(String(init?.body)).get("refresh_token")!;
      return json({ access_token: `at-${rt}`, expires_in: 3600 });
    }
    const auth = String((init?.headers as Record<string, string>)?.authorization ?? "");
    const box = inboxes[auth.replace("Bearer at-", "")];
    if (!box) return json({ error: "unauthorized" }, 401);
    const m = /messages\/([^?]+)\?format=full/.exec(url);
    if (m) {
      const msg = box.find((x) => x.id === decodeURIComponent(m[1]!))!;
      return json({
        internalDate: String(msg.at),
        payload: { mimeType: "multipart/alternative", parts: [{ mimeType: "text/html", body: { data: b64u(msg.html) } }] },
      });
    }
    return json({ messages: box.map((x) => ({ id: x.id })) });
  }) as typeof fetch;
  return { fn, log };
}

function tokenDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "macsub-gmail-"));
  for (const [name, rt] of Object.entries(files)) {
    writeFileSync(join(dir, name), JSON.stringify({ client_id: "c", client_secret: "s", refresh_token: rt, token: "stale", expiry: "2000-01-01T00:00:00" }));
  }
  return dir;
}

test("gmail source: newest matching link across both inboxes, older-than-since and other-account mails skipped", async () => {
  const dir = tokenDir({ "a.json": "A", "b.json": "B" });
  const since = Date.now() - 60_000;
  const { fn, log } = gmailFetch({
    A: [
      { id: "a1", at: since + 50, html: mailHtml("me@example.com", "older") },
      { id: "a2", at: since + 90, html: mailHtml("other@example.com", "notmine") },
    ],
    B: [
      { id: "b1", at: since + 70, html: mailHtml("me@example.com", "newest") },
      { id: "b0", at: since - 1, html: mailHtml("me@example.com", "beforelogin") },
    ],
  });
  const src = gmailMagicLinkSource({ files: [join(dir, "a.json"), join(dir, "b.json")], fetch: fn })!;
  assert.equal(src.describe, "2 Gmail inboxes");
  const link = await src.find("me@example.com", since);
  assert.equal(link, `https://claude.ai/magic-link#newest:${b64u("me@example.com")}`);
  const list = log.find((u) => u.includes("?q="))!;
  assert.match(decodeURIComponent(list), /from:mail\.anthropic\.com after:\d+ newer_than:1d/);
});

test("gmail source: one inbox failing still returns the other's link; all failing throws fixed text", async () => {
  const dir = tokenDir({ "a.json": "A", "b.json": "DEAD" });
  const since = Date.now() - 60_000;
  const { fn } = gmailFetch({ A: [{ id: "a1", at: since + 10, html: mailHtml("me@example.com") }] });
  const src = gmailMagicLinkSource({ files: [join(dir, "a.json"), join(dir, "b.json")], fetch: fn })!;
  assert.ok(await src.find("me@example.com", since));
  const dead = gmailMagicLinkSource({ files: [join(dir, "b.json")], fetch: fn })!;
  await assert.rejects(dead.find("me@example.com", since), { message: "Gmail request failed (HTTP 401)" });
  const missing = gmailMagicLinkSource({ files: [join(dir, "nope.json")], fetch: fn })!;
  await assert.rejects(missing.find("me@example.com", 1000), { message: "a Gmail token file is missing or unreadable" });
});

test("gmailTokenFiles: MACSUB_ env wins, then APINJ_, then the google_workspace_mcp credentials dir; none -> null source", () => {
  const home = mkdtempSync(join(tmpdir(), "macsub-home-"));
  assert.deepEqual(gmailTokenFiles({ HOME: home }), []);
  assert.equal(gmailMagicLinkSource({ env: { HOME: home } }), null);
  const cred = join(home, ".google_workspace_mcp", "credentials");
  mkdirSync(cred, { recursive: true });
  writeFileSync(join(cred, "b@example.com.json"), "{}");
  writeFileSync(join(cred, "a@example.com.json"), "{}");
  writeFileSync(join(cred, "oauth_states.json"), "{}");
  writeFileSync(join(cred, "notes.txt"), "");
  assert.deepEqual(gmailTokenFiles({ HOME: home }), [join(cred, "a@example.com.json"), join(cred, "b@example.com.json")]);
  assert.deepEqual(gmailTokenFiles({ HOME: home, APINJ_GMAIL_TOKEN_FILE: "/x/1.json:/x/2.json" }), ["/x/1.json", "/x/2.json"]);
  assert.deepEqual(gmailTokenFiles({ HOME: home, APINJ_GMAIL_TOKEN_FILE: "/x/1.json", MACSUB_GMAIL_TOKEN_FILE: "/y.json" }), ["/y.json"]);
});

test("agent isolated: login AND magic-link tabs open in one fresh browser context, disposed after the tabs close", async () => {
  const { handle, resolve } = deferredCallback();
  let typed = false;
  const conn = new ScriptedAgentConn({
    script: [CODE_PAGE, { ok: true }, { focused: true }, { ok: true }, { x: 7, y: 8, disabled: false }],
    repeatLast: true,
    side: [{ state: "code", code: "424242" }],
    onSend: (method, params) => {
      if (method === "Input.insertText") typed = true;
      if (typed && method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") resolve({ code: "AUTHCODE", state: "ST" });
    },
  });
  const res = await runLoginAgent(AUTH_URL, opts({ magicLink: source([LINK]), isolated: true }), { conn, startCallbackListener: () => handle });
  assert.equal(res.success, true, JSON.stringify(res));
  assert.deepEqual(conn.newTabs, [AUTH_URL, LINK]);
  assert.deepEqual(conn.tabContexts, ["CTX1", "CTX1"], "the link tab shares the login tab's context (pending-login cookie)");
  assert.deepEqual(conn.isolation, ["isolate", "dispose"]);
  assert.deepEqual(conn.closedTabs, ["T2", "T1"]);
});

test("agent isolated: a failed createBrowserContext stops the login, never falls back to the profile", async () => {
  const { handle } = deferredCallback();
  const conn = new ScriptedAgentConn({ script: [CODE_PAGE], repeatLast: true });
  conn.isolateError = new Error("Target.createBrowserContext: Not supported");
  const res = await runLoginAgent(AUTH_URL, opts({ magicLink: source([LINK]), isolated: true }), { conn, startCallbackListener: () => handle });
  assert.equal(res.success, false);
  assert.equal(res.stage, "error");
  assert.match(res.detail ?? "", /^could not open an isolated browser context: .*Not supported/);
  assert.deepEqual(conn.newTabs, [], "no tab opened in the profile");
});

test("agent default (not isolated): tabs open in the profile, no context made", async () => {
  const { handle } = deferredCallback();
  const conn = new ScriptedAgentConn({ script: [{ kind: "unknown", where: "x" }], repeatLast: true });
  await runLoginAgent(AUTH_URL, opts({ timeoutMs: 30 }), { conn, startCallbackListener: () => handle });
  assert.deepEqual(conn.tabContexts, [null]);
  assert.deepEqual(conn.isolation, []);
});

test("agent: code box renders a poll after the 'check your email' text -> announces the mail reader, never the human message", async () => {
  const { handle, resolve } = deferredCallback();
  let typed = false;
  const conn = new ScriptedAgentConn({
    // 1st poll: otp text, no code box yet (what AUTH's A4 run saw); 2nd: the box
    script: [{ kind: "otp-wait", where: "claude.ai/login" }, CODE_PAGE, { ok: true }, { focused: true }, { ok: true }, { x: 7, y: 8, disabled: false }],
    repeatLast: true,
    side: [{ state: "code", code: "424242" }],
    onSend: (method, params) => {
      if (method === "Input.insertText") typed = true;
      if (typed && method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") resolve({ code: "AUTHCODE", state: "ST" });
    },
  });
  const notes: string[] = [];
  const res = await runLoginAgent(AUTH_URL, opts({ magicLink: source([LINK]), mailPollMs: 0, onNotify: (m) => notes.push(m) }), {
    conn,
    startCallbackListener: () => handle,
  });
  assert.equal(res.success, true, JSON.stringify(res));
  assert.deepEqual(notes.filter((n) => /one-time code required/.test(n)), [], "no human hand-off");
  assert.equal(notes.filter((n) => /emailed a sign-in link .* 2 Gmail inboxes/.test(n)).length, 1, "the marker line printed once");
});

test("agent: with a mail reader but no code box after the grace period -> asks a human once", async () => {
  const { handle } = deferredCallback();
  const conn = new ScriptedAgentConn({ script: [{ kind: "otp-wait", where: "claude.ai/login" }], repeatLast: true });
  const notes: string[] = [];
  await runLoginAgent(AUTH_URL, opts({ magicLink: source([LINK]), codeFieldGraceMs: 30, timeoutMs: 200, otpTimeoutMs: 0, onNotify: (m) => notes.push(m) }), {
    conn,
    startCallbackListener: () => handle,
  });
  assert.equal(notes.filter((n) => /one-time code required/.test(n)).length, 1);
  assert.equal(notes.filter((n) => /emailed a sign-in link/.test(n)).length, 0);
});
