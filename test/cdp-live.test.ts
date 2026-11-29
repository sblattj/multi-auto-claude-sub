/**
 * OPTIONAL live test — exercises PAGE_CLASSIFIER_EXPR / focus emulation / trusted
 * click / focusAndType against a real Chrome on the local debug port, using a
 * data: URL fixture (loopback only, no external network). Skipped unless
 * MACSUB_CDP_LIVE=1; auto-skips when no debug endpoint is discoverable.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { CdpConnection, discoverBase, evalInPage } from "../src/cdp/connection.js";
import { CONTINUE_BUTTON_EXPR, EMAIL_FIELD_EXPR, PAGE_CLASSIFIER_EXPR } from "../src/cdp/classify.js";
import { pollForActionable, trustedClick, withFocusEmulation } from "../src/cdp/focus.js";
import { focusAndType } from "../src/cdp/fill.js";

const LIVE = process.env.MACSUB_CDP_LIVE === "1";

const fixture = `<!doctype html><html><body>
  <input type="email" placeholder="email">
  <button id="b" disabled>Authorize</button>
  <script>
    setTimeout(() => { document.getElementById("b").disabled = false; }, 300);
  </script>
</body></html>`;

test(
  "live: classify + trusted-click focus-gated Authorize + email fill on data: fixture",
  { skip: LIVE ? false : "set MACSUB_CDP_LIVE=1 to run" },
  async () => {
    const base = await discoverBase();
    assert.ok(base, "no Chrome DevTools endpoint discovered");
    const conn = await CdpConnection.open(base);
    let targetId = "";
    try {
      // Chrome refuses top-level data: URLs via /json/new (tab stays about:blank),
      // so open our own blank tab and navigate it over our WebSocket instead.
      const tab = await conn.newTab("about:blank");
      targetId = tab.targetId;
      await conn.send("Page.navigate", { url: "data:text/html;charset=utf-8," + encodeURIComponent(fixture) });

      const result = await withFocusEmulation(conn, async () => {
        // wait for the data: page to parse (fresh tab starts as about:blank/unknown)
        const deadline = Date.now() + 5000;
        let first: unknown = null;
        while (Date.now() < deadline) {
          first = await evalInPage(conn, PAGE_CLASSIFIER_EXPR);
          if ((first as { kind?: string })?.kind !== "unknown") break;
          await new Promise((r) => setTimeout(r, 100));
        }
        // classifier precedence: authorize-button (disabled) beats the email field
        assert.equal((first as { kind?: string })?.kind, "authorize-button");
        assert.equal((first as { disabled?: boolean })?.disabled, true);

        await focusAndType(conn, EMAIL_FIELD_EXPR, "macsub-live@example.com");

        // button enables after 300ms — pollForActionable must wait it out
        const hit = await pollForActionable(conn, {
          timeoutMs: 5000,
          pollMs: 50,
          kinds: ["authorize-button"],
        });
        assert.equal(hit.disabled, false);
        await trustedClick(conn, { x: hit.x, y: hit.y });

        return evalInPage(conn, `document.querySelector("input[type=email]").value`);
      });
      assert.equal(result, "macsub-live@example.com");
    } finally {
      if (targetId) await conn.closeTab(targetId).catch(() => {});
      conn.close();
    }
  },
);

/** Same layout as the claude.ai / Console login pages: provider buttons first,
 *  then a form holding the (login_hint-prefilled) email field, its submit, and SSO. */
const loginFixture = `<!doctype html><html><body>
  <button type="button" onclick="window.clicked='google'">Continue with Google</button>
  <button type="button" onclick="window.clicked='apple'">Continue with Apple</button>
  <form onsubmit="event.preventDefault(); window.clicked='email:' + this.querySelector('input').value">
    <input type="email" id="email" value="prefilled@example.com">
    <button type="submit">Continue with email</button>
    <button type="button" onclick="window.clicked='sso'">Continue with SSO</button>
  </form>
</body></html>`;

test(
  "live: login page -> email replaces the prefill, Continue clicks the email submit (not Google)",
  { skip: LIVE ? false : "set MACSUB_CDP_LIVE=1 to run" },
  async () => {
    const base = await discoverBase();
    assert.ok(base, "no Chrome DevTools endpoint discovered");
    const conn = await CdpConnection.open(base);
    let targetId = "";
    try {
      const tab = await conn.newTab("about:blank");
      targetId = tab.targetId;
      await conn.send("Page.navigate", { url: "data:text/html;charset=utf-8," + encodeURIComponent(loginFixture) });

      const clicked = await withFocusEmulation(conn, async () => {
        const deadline = Date.now() + 5000;
        let cls: unknown = null;
        while (Date.now() < deadline) {
          cls = await evalInPage(conn, PAGE_CLASSIFIER_EXPR);
          if ((cls as { kind?: string })?.kind === "email-field") break;
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal((cls as { kind?: string })?.kind, "email-field");

        await focusAndType(conn, EMAIL_FIELD_EXPR, "me@example.com");
        assert.equal(await evalInPage(conn, `document.getElementById("email").value`), "me@example.com");

        const btn = (await evalInPage(conn, CONTINUE_BUTTON_EXPR)) as { x: number; y: number };
        await trustedClick(conn, btn);
        return evalInPage(conn, `window.clicked`);
      });
      assert.equal(clicked, "email:me@example.com");
    } finally {
      if (targetId) await conn.closeTab(targetId).catch(() => {});
      conn.close();
    }
  },
);

test(
  "live: newTab lands on the requested URL (query string and all), not about:blank",
  { skip: LIVE ? false : "set MACSUB_CDP_LIVE=1 to run" },
  async () => {
    const base = await discoverBase();
    assert.ok(base, "no Chrome DevTools endpoint discovered");
    const server = http.createServer((_req, res) => res.end("<!doctype html><title>ok</title>"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const want = `http://127.0.0.1:${port}/authorize?a=1&redirect_uri=http%3A%2F%2Flocalhost%3A5555%2Fcallback&b=2`;
    const conn = await CdpConnection.open(base);
    let targetId = "";
    try {
      targetId = (await conn.newTab(want)).targetId;
      let href = "";
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && href !== want) {
        href = String(await evalInPage(conn, "location.href"));
        if (href !== want) await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(href, want);
    } finally {
      if (targetId) await conn.closeTab(targetId).catch(() => {});
      conn.close();
      server.close();
    }
  },
);

test(
  "live: a side tab and back — useTab routes page commands to the first tab after the second closes",
  { skip: LIVE ? false : "set MACSUB_CDP_LIVE=1 to run" },
  async () => {
    const base = await discoverBase();
    assert.ok(base, "no Chrome DevTools endpoint discovered");
    const conn = await CdpConnection.open(base);
    const opened: string[] = [];
    try {
      const a = await conn.newTab("about:blank");
      opened.push(a.targetId);
      await conn.send("Page.navigate", { url: "data:text/html,<title>macsub-A</title>" });
      const b = await conn.newTab("about:blank");
      opened.push(b.targetId);
      await conn.send("Page.navigate", { url: "data:text/html,<title>macsub-B</title>" });
      const title = async () => {
        const deadline = Date.now() + 5000;
        let t: unknown = "";
        while (Date.now() < deadline && !/macsub-/.test(String(t))) {
          t = await evalInPage(conn, "document.title");
          await new Promise((r) => setTimeout(r, 50));
        }
        return t;
      };
      assert.equal(await title(), "macsub-B", "newTab made the side tab active");
      await conn.closeTab(b.targetId);
      opened.pop();
      await assert.rejects(evalInPage(conn, "1"), "no active tab after closing it");
      conn.useTab(a.targetId);
      assert.equal(await title(), "macsub-A", "useTab routed back to the login tab");
      assert.throws(() => conn.useTab(b.targetId), /no session/);
    } finally {
      for (const id of opened) await conn.closeTab(id).catch(() => {});
      conn.close();
    }
  },
);

test("live: isolate() opens tabs in a cookie-less context and disposeIsolation() removes it", { skip: !LIVE }, async () => {
  const base = await discoverBase();
  assert.ok(base);
  const conn = await CdpConnection.open(base);
  try {
    const browser = conn as unknown as { sendOn<T>(m: string, p: Record<string, unknown>, s: undefined): Promise<T> };
    await conn.isolate();
    const tab = await conn.newTab("about:blank");
    const { targetInfos } = await browser.sendOn<{ targetInfos: Array<{ targetId: string; type?: string; browserContextId?: string }> }>("Target.getTargets", {}, undefined);
    const mine = targetInfos.find((t) => t.targetId === tab.targetId);
    // Vivaldi starts its own UI extension (app + workers) in every new context; only page tabs count
    const others = targetInfos.filter((t) => t.targetId !== tab.targetId && t.type === "page");
    assert.ok(mine?.browserContextId, "tab has a context id");
    assert.ok(others.every((t) => t.browserContextId !== mine!.browserContextId), "no other page tab shares it");
    const ck = await conn.send<{ cookies: unknown[] }>("Network.getCookies", { urls: ["https://claude.ai/"] });
    assert.equal(ck.cookies.length, 0, "no claude.ai cookies in the fresh context");
    await conn.closeTab(tab.targetId);
    await conn.disposeIsolation();
    const after = await browser.sendOn<{ targetInfos: Array<{ targetId: string }> }>("Target.getTargets", {}, undefined);
    assert.ok(!after.targetInfos.some((t) => t.targetId === tab.targetId));
  } finally {
    conn.close();
  }
});
