/**
 * claude.ai's email step, as served 2026-11-28 (test/fixtures/claude-login-email-form.html),
 * run through the real page expressions in a real DOM (happy-dom). Layout is stubbed:
 * an element is visible unless it or an ancestor carries the hidden attribute.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Window, type Element } from "happy-dom";
import { CONTINUE_BUTTON_EXPR, EMAIL_FIELD_EXPR, PAGE_CLASSIFIER_EXPR } from "../src/cdp/classify.js";

const FIXTURE = readFileSync(new URL("./fixtures/claude-login-email-form.html", import.meta.url), "utf8");

function loadLoginPage() {
  const window = new Window({ url: "https://claude.ai/login" });
  const document = window.document;
  document.body.innerHTML = FIXTURE;
  const all = Array.from(document.querySelectorAll("*"));
  const proto = Object.getPrototypeOf(document.body);
  let base = proto;
  while (base && !Object.prototype.hasOwnProperty.call(base, "getBoundingClientRect")) base = Object.getPrototypeOf(base);
  Object.defineProperty(base ?? proto, "getBoundingClientRect", {
    configurable: true,
    value(this: Element) {
      for (let n: Element | null = this; n; n = n.parentElement) {
        if (n.hasAttribute("hidden")) return { left: 0, top: 0, width: 0, height: 0 };
      }
      return { left: 0, top: all.indexOf(this) * 10, width: 200, height: 10 };
    },
  });
  const run = (expr: string): unknown =>
    new Function("document", "location", "getComputedStyle", `return ${expr}`)(
      document,
      window.location,
      window.getComputedStyle.bind(window),
    );
  return { window, document, run, topOf: (el: Element) => all.indexOf(el) * 10 };
}

test("fixture: the classifier sees today's page as email-field", async () => {
  const { window, run } = loadLoginPage();
  const cls = run(PAGE_CLASSIFIER_EXPR) as { kind: string; where: string };
  assert.equal(cls.kind, "email-field");
  assert.equal(cls.where, "claude.ai/login");
  assert.equal((run(EMAIL_FIELD_EXPR) as Element).id, "email");
  await window.happyDOM.close();
});

test("fixture: CONTINUE_BUTTON_EXPR finds 'Continue with email' despite its hidden 'Continue with SSO' label", async () => {
  const { window, document, run, topOf } = loadLoginPage();
  const submit = document.querySelector("button[data-testid=continue]")!;
  const hit = run(CONTINUE_BUTTON_EXPR) as { y: number; disabled: boolean } | null;
  assert.notEqual(hit, null, "the email form's submit must be found (v0.1.13 returned null here)");
  assert.equal(hit!.y, topOf(submit) + 5, "center of the email form's own submit button");
  assert.equal(hit!.disabled, false);
  await window.happyDOM.close();
});

test("fixture: with the SSO label shown, the button is skipped (provider filter still applies)", async () => {
  const { window, document, run } = loadLoginPage();
  document.querySelector("[data-submit-label=email]")!.setAttribute("hidden", "");
  document.querySelector("[data-submit-label=sso]")!.removeAttribute("hidden");
  assert.equal(run(CONTINUE_BUTTON_EXPR), null, "never click a submit that currently says SSO");
  await window.happyDOM.close();
});
