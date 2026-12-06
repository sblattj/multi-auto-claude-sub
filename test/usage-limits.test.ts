import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { isPlanLimit, LATE_HOOK_MS, LIMIT_FALLBACK_MS, readLimits, recordLimit, recordSwap } from "../src/usage/limits.js";
import { renderStatusline } from "../src/usage/statusline.js";
import type { UsageSnapshot } from "../src/usage/usage.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 6, 12);

async function file(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "macsub-limits-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "limits.json");
}
const snap = (session: [number, number] | null, scoped: [number, number][] = []): UsageSnapshot => ({
  fetchedAt: NOW,
  weekly: { pct: 50, resetsAt: NOW + 90 * HOUR },
  ...(session ? { session: { pct: session[0], resetsAt: NOW + session[1] } } : {}),
  scoped: scoped.map(([pct, at]) => ({ label: "Model", pct, resetsAt: NOW + at })),
});

test("isPlanLimit: spent limits count, throttles and credit prompts do not", () => {
  for (const m of [undefined, "", "You've hit your weekly limit \u00b7 resets 3pm", "You've reached your limit"]) assert.equal(isPlanLimit(m), true, String(m));
  for (const m of [
    "API Error: Server is temporarily limiting requests (not your usage limit) \u00b7 x",
    "API Error: Request rejected (429)",
    "Opus is experiencing high load, please use /model to switch to Sonnet",
    "Opus requires usage credits. /model to switch models.",
  ]) assert.equal(isPlanLimit(m), false, m);
});

test("recordLimit: until the 5-hour reset, else the spent per-model limit, else a fixed time", async (t) => {
  const f = await file(t);
  const until = async (u?: UsageSnapshot) => {
    await recordLimit(f, "A", u ? { A: u } : {}, NOW);
    return (await readLimits(f)).until.A! - NOW;
  };
  assert.equal(await until(snap([97, 2 * HOUR])), 2 * HOUR);
  assert.equal(await until(snap([40, 2 * HOUR], [[100, 50 * HOUR]])), 50 * HOUR);
  assert.equal(await until(snap([99, 2 * HOUR], [[100, 50 * HOUR]])), 2 * HOUR);
  assert.equal(await until(snap([99, -HOUR])), LIMIT_FALLBACK_MS);
  assert.equal(await until(), LIMIT_FALLBACK_MS);
});

test("recordLimit: right after a swap the limit belongs to the account just left", async (t) => {
  const f = await file(t);
  await recordSwap(f, "A", "B", NOW);
  assert.equal(await recordLimit(f, "B", {}, NOW + LATE_HOOK_MS - 1), "A");
  assert.equal(await recordLimit(f, "B", {}, NOW + LATE_HOOK_MS), "B");
});

test("recordLimit and recordSwap at the same time keep both", async (t) => {
  const f = await file(t);
  await Promise.all([recordLimit(f, "A", {}, NOW), recordSwap(f, "A", "B", NOW), recordLimit(f, "A", {}, NOW), recordLimit(f, "C", {}, NOW)]);
  const s = await readLimits(f);
  assert.deepEqual(Object.keys(s.until).sort(), ["A", "C"]);
  assert.deepEqual(s.lastSwap, { from: "A", to: "B", at: NOW });
});

test("status line: points away from an account with a recorded limit", () => {
  const cache = { A: snap([97, 2 * HOUR]), B: { ...snap([0, 2 * HOUR]), weekly: { pct: 0, resetsAt: NOW + 160 * HOUR } } };
  const line = (limits?: Record<string, number>) =>
    renderStatusline({ names: ["A", "B"], activeName: "A", cache, now: NOW, color: false, ...(limits ? { limits } : {}) });
  assert.doesNotMatch(line(), /\u2192/);
  assert.match(line({ A: NOW + HOUR }), /\u2192 B/);
});
