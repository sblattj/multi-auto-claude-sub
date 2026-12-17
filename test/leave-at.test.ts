import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_LEAVE_AT, MIN_LEAVE_AT, parseLeaveAt, pickBest, rankAccounts, SWITCH_MIN_LEFT, type Candidate } from "../src/usage/rank.js";
import type { UsageWindow } from "../src/usage/usage.js";

// Issue #56: leave an account at a configurable share of its week used (default 98%).
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const acct = (name: string, weekly: UsageWindow): Candidate => ({ name, usage: { fetchedAt: NOW, scoped: [], weekly } });
const w = (pct: number, resetsIn: number): UsageWindow => ({ pct, resetsAt: NOW + resetsIn });
const pick = (used: number, resetsIn: number, leaveAt?: number) =>
  pickBest(rankAccounts([acct("A", w(used, resetsIn)), acct("B", w(20, 6 * DAY))], NOW, leaveAt === undefined ? {} : { leaveAt }), "A")!.name;

test("#56 default leave-at is 98% used, and it must stay above 100 - SWITCH_MIN_LEFT", () => {
  assert.equal(DEFAULT_LEAVE_AT, 98);
  assert.equal(MIN_LEAVE_AT, 100 - SWITCH_MIN_LEFT + 1);
});

test("#56 default: 96% used with the reset days away is kept (0.7.x left it)", () => {
  assert.equal(pick(96, 3 * DAY), "A");
  assert.equal(pick(97.9, 3 * DAY), "A");
});

test("#56 default: 98% used is left, whatever the reset time (no 24h use-it-up exception)", () => {
  assert.equal(pick(98, 3 * DAY), "B");
  assert.equal(pick(98, 10 * HOUR), "B");
  assert.equal(pick(99.9, HOUR), "B");
});

test("#56 a configured leave-at moves the line", () => {
  assert.equal(pick(98, 3 * DAY, 99), "A");
  assert.equal(pick(99, 3 * DAY, 99), "B");
  assert.equal(pick(95, 3 * DAY, 95), "B");
  // 100: never leave early, only at the limit
  assert.equal(pick(99.9, 3 * DAY, 100), "A");
});

test("#56 parseLeaveAt: a percent from 91 to 100, else a clear error", () => {
  assert.equal(parseLeaveAt("98"), 98);
  assert.equal(parseLeaveAt("98%"), 98);
  assert.equal(parseLeaveAt("99.5"), 99.5);
  assert.equal(parseLeaveAt("100"), 100);
  for (const bad of ["90", "0", "101", "abc", "", "-98"]) assert.throws(() => parseLeaveAt(bad), /--leave-at/, bad);
});
