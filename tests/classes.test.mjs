// node --test tests/classes.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { cuts, jenks } from "../web/classes.js";

const spread = g => { const m = g.reduce((a, b) => a + b, 0) / g.length; return g.reduce((a, b) => a + (b - m) ** 2, 0); };
const cost = (v, at) => [-Infinity, ...at].reduce((t, from, i, all) => t + spread(v.filter(x => x >= from && x < (all[i + 1] ?? Infinity))), 0);
function brute(v, k) { let best = Infinity; const go = (i, left, sum) => { if (!left) { best = Math.min(best, sum + spread(v.slice(i))); return; } for (let j = i + 1; j <= v.length - left; j++) go(j, left - 1, sum + spread(v.slice(i, j))); }; go(0, k - 1, 0); return best; }

test("jenks finds the least variance any split can have", () => {
  let seed = 7; const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  for (let t = 0; t < 60; t++) {
    const v = Array.from({ length: 6 + t % 9 }, () => rnd() ** 4 * 30000).sort((a, b) => a - b), k = 3 + t % 3;
    assert.ok(Math.abs(cost(v, jenks(v, k)) - brute(v, k)) < 1e-3 * (1 + brute(v, k)));
  }
});
test("jenks splits obvious groups", () => assert.deepEqual(jenks([1, 2, 3, 50, 51, 52, 900, 910], 3), [50, 900]));
test("quantile classes hold equal counts", () => {
  const v = Array.from({ length: 100 }, (_, i) => i ** 2), at = [0, ...cuts(v, "quantile", 5), Infinity];
  assert.deepEqual(at.slice(1).map((to, i) => v.filter(x => x >= at[i] && x < to).length), [20, 20, 20, 20, 20]);
});
test("equal and logarithmic steps", () => {
  assert.deepEqual(cuts([0, 10, 100], "equal", 4), [25, 50, 75]);
  const at = cuts([1, 5, 1000], "log", 3); assert.ok(Math.abs(at[0] - 10) < 1e-9 && Math.abs(at[1] - 100) < 1e-9);
});
test("one value, or all the same, gives one class", () => { for (const m of ["jenks", "quantile", "equal", "log", "sd"]) { assert.deepEqual(cuts([5], m, 5), []); assert.deepEqual(cuts([5, 5, 5], m, 5), []); } });
