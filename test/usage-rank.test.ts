import test from "node:test";
import assert from "node:assert/strict";
import { pickBest, rankAccounts, rankOne, type Candidate } from "../src/usage/rank.js";
import type { UsageWindow } from "../src/usage/usage.js";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function acct(name: string, weekly?: UsageWindow): Candidate {
  return weekly ? { name, usage: { fetchedAt: NOW, scoped: [], weekly } } : { name };
}
const w = (pct: number, resetsIn: number | null): UsageWindow => ({
  pct,
  resetsAt: resetsIn === null ? null : NOW + resetsIn,
});
const names = (cands: Candidate[]) => rankAccounts(cands, NOW).map((r) => r.name);

test("the example: A 90% used resetting in a week loses to B 10% used resetting in a day", () => {
  assert.deepEqual(names([acct("A", w(90, 7 * DAY)), acct("B", w(10, DAY))]), ["B", "A"]);
});

test("use it or lose it: half a week left that resets tomorrow beats a fresh week", () => {
  // A: 50% left but gone in 1d. B: 90% left for 7d. Spend A first, B keeps.
  assert.deepEqual(names([acct("A", w(50, DAY)), acct("B", w(10, 7 * DAY))]), ["A", "B"]);
});

test("an unstarted week counts as a full week away", () => {
  const r = rankOne(acct("A", w(0, null)), NOW);
  assert.equal(r.tier, "ready");
  assert.equal(r.deadline, NOW + 7 * DAY);
});

// issue #13: now Sat 9:30 AM. A 84% used resets Tue 1 PM (75.5h); B fresh resets next Sat 7 AM (165.5h).
// The old "% left per hour" score picked B (100/165.5 = 0.60 vs 16/75.5 = 0.21) and A's 16% expired unused.
test("issue #13: the account whose week resets sooner is used first while it has room", () => {
  const ranked = rankAccounts([acct("A", w(84, 75.5 * HOUR)), acct("B", w(0, 165.5 * HOUR))], NOW);
  assert.deepEqual(ranked.map((r) => r.name), ["A", "B"]);
  assert.equal(pickBest(ranked, "A")!.name, "A");
  assert.equal(pickBest(ranked, "B")!.name, "A");
  assert.equal(pickBest(ranked, null)!.name, "A");
});

// Made-up accounts. A resets in 10h. B: fresh week, resets in 165h.
// 0.2.0 moved to B at 97% and A's last 3% expired; since #56 A is used up to the leave-at line (98%).
test("use it up: the sooner-resetting account is kept until the leave-at line", () => {
  const B = acct("B", w(0, 165 * HOUR));
  for (const used of [84, 95, 97, 97.9]) {
    assert.equal(pickBest(rankAccounts([acct("A", w(used, 10 * HOUR)), B], NOW), "A")!.name, "A", `${used}% used`);
  }
  for (const used of [98, 99.9, 100]) {
    assert.equal(pickBest(rankAccounts([acct("A", w(used, 10 * HOUR)), B], NOW), "A")!.name, "B", `${used}% used`);
  }
});

// Made-up accounts. The last few % are not worth a limit stop: a swap before the limit lets
// running sessions carry on (#56: at 98% used, whatever the reset time).
test("an account is left once 98% of its week is used, whatever its reset time", () => {
  const B = acct("B", w(20, 6 * DAY));
  const pick = (used: number, resetsIn: number, b = B) => pickBest(rankAccounts([acct("A", w(used, resetsIn)), b], NOW), "A")!.name;
  assert.equal(pick(96, 3 * DAY), "A");
  assert.equal(pick(97.9, 3 * DAY), "A");
  assert.equal(pick(98, 3 * DAY), "B"); // exactly the line
  assert.equal(pick(98, DAY), "B");
  assert.equal(pick(99.9, HOUR), "B");
  // also when the other week resets later or has not started
  assert.equal(pick(98, 3 * DAY, acct("B", w(0, null))), "B");
});

test("nearly spent, but the other account has too little left or is unknown: stay until the limit", () => {
  const A = acct("A", w(98, 3 * DAY));
  for (const B of [acct("B", w(91, 5 * DAY)), acct("B", w(98, 5 * DAY)), acct("B", w(98, 2 * DAY)), acct("B", w(100, 5 * DAY)), acct("B")]) {
    assert.equal(pickBest(rankAccounts([A, B], NOW), "A")!.name, "A");
  }
  assert.equal(pickBest(rankAccounts([A, acct("B", w(90, 5 * DAY))], NOW), "A")!.name, "B");
  // both past the line: each stays put until it is at its limit, then the other's rest is used
  const B = acct("B", w(99, 5 * DAY));
  assert.equal(pickBest(rankAccounts([A, B], NOW), "B")!.name, "B");
  assert.equal(pickBest(rankAccounts([acct("A", w(100, 3 * DAY)), B], NOW), "A")!.name, "B");
});

test("no swapping back and forth: a steady week moves at most once per account, plus the last rests", () => {
  for (const offset of [1, 12, 30, 60, 100, 160]) {
    for (const perHour of [1, 2, 4, 8]) {
      const left = { A: 100, B: 100 };
      const resets = { A: NOW + 3 * DAY, B: NOW + 3 * DAY + offset * HOUR };
      let cur: "A" | "B" = "A";
      const swaps: string[] = [];
      for (let t = NOW; t < NOW + 3 * DAY; t += 10 * 60_000) {
        const cand = (n: "A" | "B"): Candidate => ({
          name: n,
          usage: { fetchedAt: t, scoped: [], weekly: { pct: Math.round(100 - left[n]), resetsAt: resets[n] } },
        });
        const best = pickBest(rankAccounts([cand("A"), cand("B")], t), cur)!.name as "A" | "B";
        if (best !== cur && rankOne(cand(best), t).tier !== "blocked") {
          swaps.push(`${cur}>${best}`);
          cur = best;
        }
        left[cur] = Math.max(0, left[cur] - perHour / 6);
      }
      // A>B when A is nearly spent; B>A and A>B only to use up the rests
      assert.ok(swaps.length <= 3, `offset ${offset}h, ${perHour}%/h: ${swaps.join(" ")}`);
    }
  }
});

// Claude plans no longer have a 5-hour limit; a cache written by an older macsub can still hold one.
test("a 5-hour window left in an old cache changes nothing", () => {
  const old = (name: string, weekly: UsageWindow, pct: number): Candidate => {
    const usage = { fetchedAt: NOW, scoped: [], weekly, session: { pct, resetsAt: NOW + 3 * HOUR } };
    return { name, usage };
  };
  const B = acct("B", w(0, 6 * DAY));
  for (const pct of [85, 100]) {
    const A = old("A", w(40, DAY), pct);
    assert.equal(rankOne(A, NOW).tier, "ready");
    assert.equal(pickBest(rankAccounts([A, B], NOW), "A")!.name, "A");
    assert.equal(pickBest(rankAccounts([A, B], NOW), "B")!.name, "A");
  }
});

test("never moves onto an account that is nearly spent while a better one is usable", () => {
  const C = acct("C", w(40, 6 * DAY));
  const spentWeek = acct("A", w(95, DAY));
  const pick = (a: Candidate, b: Candidate, current: string) => pickBest(rankAccounts([a, b, C], NOW), current)!.name;
  const usable = acct("B", w(50, 5 * DAY));
  const blocked = acct("B", w(100, 5 * DAY));
  assert.equal(pick(spentWeek, usable, "B"), "B");
  assert.equal(pick(spentWeek, blocked, "B"), "C");
  // nothing better: a sliver still beats a blocked account
  assert.equal(pickBest(rankAccounts([spentWeek, blocked], NOW), "B")!.name, "A");
});

test("a sliver at the top does not hide the next account whose week ends sooner", () => {
  const ranked = rankAccounts([acct("A", w(95, DAY)), acct("B", w(40, 2 * DAY)), acct("C", w(0, 6 * DAY))], NOW);
  assert.equal(pickBest(ranked, "C")!.name, "B");
});

test("a recorded limit blocks an account whose numbers still show room", () => {
  const A: Candidate = { ...acct("A", w(60, DAY)), limitedUntil: NOW + 2 * HOUR };
  const B = acct("B", w(10, 6 * DAY));
  assert.equal(rankOne(A, NOW).tier, "blocked");
  assert.equal(rankOne(A, NOW).availableAt, NOW + 2 * HOUR);
  assert.equal(pickBest(rankAccounts([A, B], NOW), "A")!.name, "B");
  assert.equal(pickBest(rankAccounts([A, B], NOW), "B")!.name, "B");
  assert.equal(rankOne({ ...A, limitedUntil: NOW }, NOW).tier, "ready");
});

test("at a limit, an account with unknown usage is worth a try; otherwise it is not", () => {
  const U = acct("U");
  assert.equal(pickBest(rankAccounts([acct("A", w(100, DAY)), U], NOW), "A")!.name, "U");
  assert.equal(pickBest(rankAccounts([acct("A", w(99, DAY)), U], NOW), "A")!.name, "A");
});

// Made-up accounts. A is working, but its usage reply has no weekly number. B: 98% used, resets in 2 days.
// 0.3.0 left A for B's last 2%.
test("a missing weekly number is never a reason to leave the current account", () => {
  const noWeek: Candidate = { name: "A", usage: { fetchedAt: NOW, scoped: [] } };
  for (const A of [noWeek, acct("A")]) {
    for (const B of [acct("B", w(98, 2 * DAY)), acct("B", w(10, DAY))]) {
      assert.equal(pickBest(rankAccounts([A, B], NOW), "A")!.name, "A");
    }
    // a refused session still is
    const refused = { ...A, limitedUntil: NOW + HOUR };
    assert.equal(pickBest(rankAccounts([refused, acct("B", w(98, 2 * DAY))], NOW), "A")!.name, "B");
  }
});

test("an account whose week has not started is used last, so its clock starts late", () => {
  assert.deepEqual(names([acct("A", w(0, null)), acct("B", w(70, 6 * DAY))]), ["B", "A"]);
});

test("pickBest stays put when the other week resets less than 6h sooner", () => {
  const ranked = rankAccounts([acct("A", w(50, 2 * DAY)), acct("B", w(20, 2 * DAY + 4 * HOUR))], NOW);
  assert.equal(ranked[0]!.name, "A");
  assert.equal(pickBest(ranked, "B")!.name, "B");
  const far = rankAccounts([acct("A", w(50, 2 * DAY)), acct("B", w(20, 2 * DAY + 7 * HOUR))], NOW);
  assert.equal(pickBest(far, "B")!.name, "A");
});

test("pickBest does not leave a usable account for a sliver under 10% left", () => {
  const ranked = rankAccounts([acct("A", w(92, DAY)), acct("B", w(50, 5 * DAY))], NOW);
  assert.equal(ranked[0]!.name, "A");
  assert.equal(pickBest(ranked, "B")!.name, "B");
  assert.equal(pickBest(ranked, null)!.name, "A");
});

test("accounts at a limit are skipped; with all blocked, soonest free comes first", () => {
  assert.deepEqual(names([acct("A", w(100, 2 * DAY)), acct("B", w(95, 6 * DAY))]), ["B", "A"]);
  const C = acct("C", w(100, DAY));
  assert.equal(rankOne(C, NOW).availableAt, NOW + DAY);
  assert.deepEqual(names([acct("A", w(100, 2 * DAY)), C]), ["C", "A"]);
});

test("stale cached windows whose reset passed count as empty", () => {
  const r = rankOne(acct("A", w(100, -HOUR)), NOW);
  assert.equal(r.tier, "ready");
  assert.equal(r.weeklyLeft, 100);
});

test("unknown usage ranks after usable accounts but before blocked ones", () => {
  assert.deepEqual(names([acct("U"), acct("X", w(100, DAY)), acct("L", w(99, DAY))]), ["L", "U", "X"]);
});

test("pickBest keeps the current account on a near tie, switches on a clear win", () => {
  const near = rankAccounts([acct("A", w(50, 2 * DAY)), acct("B", w(45, 2 * DAY))], NOW);
  assert.equal(near[0]!.name, "B");
  assert.equal(pickBest(near, "A")!.name, "A"); // 50 vs 55 left: not worth a swap
  const clear = rankAccounts([acct("A", w(90, 7 * DAY)), acct("B", w(10, DAY))], NOW);
  assert.equal(pickBest(clear, "A")!.name, "B");
  assert.equal(pickBest(clear, null)!.name, "B");
});

test("pickBest: nothing known → undefined", () => {
  assert.equal(pickBest(rankAccounts([acct("A"), acct("B")], NOW), "A"), undefined);
  assert.equal(pickBest([], null), undefined);
});
