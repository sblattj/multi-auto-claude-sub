/**
 * The claude.ai magic-link page (`/magic-link#<nonce>:<b64 email>`), as served
 * 2026-11-28 (test/fixtures/claude-magic-link-page.html). PURE module, no CDP.
 *
 * What the page does (its own script, read from claude.ai's bundle):
 * - no pending-login cookie for this address: POST exchange_nonce_for_code and
 *   show "Use verification code to continue" with the code in [data-link-code]
 *   (picture "enterCode"). The code goes into the tab that started the login.
 * - a pending-login cookie for this address: show "Continue as <email>"
 *   (picture "confirmSignIn"), a button that arms after a short delay; pressing
 *   it signs in right here and the page navigates away from /magic-link.
 * - a second-factor step ([data-link-view="second_factor"]) or any other
 *   picture (linkInvalid "Couldn't verify this link", tooManyTries,
 *   companyManaged, verifyIdentity, desktopApp, ...). linkInvalid is also the
 *   server-rendered default before the script runs, so "invalid" only counts
 *   after a grace period.
 */

export type LinkPageState =
  | { state: "code"; code: string }
  | { state: "confirm"; x?: number; y?: number; disabled: boolean }
  | { state: "left"; where: string }
  | { state: "second-factor" }
  | { state: "invalid"; picture: string }
  | { state: "waiting" };

export const LINK_PAGE_EXPR = `(() => {
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const shownUp = (el) => { for (let n = el; n; n = n.parentElement) if (n.hidden) return false; return true; };
  if (!/^\\/magic-link\\/?$/.test(location.pathname)) {
    if (location.host !== "claude.ai") return { state: "waiting" };
    if (/^\\/login\\/?$/.test(location.pathname)) return { state: "waiting" };
    return { state: "left", where: (location.host + location.pathname).slice(0, 120) };
  }
  const sf = document.querySelector('[data-link-view="second_factor"]');
  if (sf && shownUp(sf)) return { state: "second-factor" };
  const code = document.querySelector("[data-link-code]");
  if (code && shownUp(code)) { const d = (code.textContent || "").replace(/\\D/g, ""); if (d.length >= 4 && d.length <= 12) return { state: "code", code: d }; }
  const pic = document.querySelector("[data-link-picture]");
  const picture = pic ? String(pic.getAttribute("data-picture") || "") : "";
  const waiting = document.querySelector('[data-link-view="waiting"]');
  if (waiting && shownUp(waiting)) return { state: "waiting" };
  if (picture === "confirmSignIn") {
    const btn = Array.from(document.querySelectorAll("[data-link-actions] button,[data-link-actions] a,[data-link-actions] [role=button]")).find(b => visible(b) && shownUp(b));
    if (!btn) return { state: "confirm", disabled: true };
    const r = btn.getBoundingClientRect();
    const host = btn.closest("cds-button");
    const disabled = !!(btn.disabled || btn.getAttribute("aria-disabled") === "true" || (host && host.hasAttribute("disabled")));
    return { state: "confirm", x: r.left + r.width / 2, y: r.top + r.height / 2, disabled };
  }
  if (picture === "" || picture === "waiting" || picture === "enterCode") return { state: "waiting" };
  return { state: "invalid", picture };
})()`;

/** Defensive parse of LINK_PAGE_EXPR's result. Anything unexpected reads as "waiting". */
export function parseLinkPage(raw: unknown): LinkPageState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { state: "waiting" };
  const r = raw as Record<string, unknown>;
  switch (r.state) {
    case "code":
      return typeof r.code === "string" && /^\d{4,12}$/.test(r.code) ? { state: "code", code: r.code } : { state: "waiting" };
    case "confirm": {
      const out: LinkPageState = { state: "confirm", disabled: r.disabled !== false };
      if (typeof r.x === "number" && Number.isFinite(r.x)) out.x = r.x;
      if (typeof r.y === "number" && Number.isFinite(r.y)) out.y = r.y;
      return out;
    }
    case "left":
      return { state: "left", where: typeof r.where === "string" ? r.where.slice(0, 120) : "" };
    case "second-factor":
      return { state: "second-factor" };
    case "invalid":
      return { state: "invalid", picture: typeof r.picture === "string" ? r.picture.slice(0, 40) : "" };
    default:
      return { state: "waiting" };
  }
}
