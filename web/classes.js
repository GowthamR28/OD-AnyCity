// Ways to cut a set of values into colour classes. Each takes values sorted from low to high and
// a class count, and returns where the second and later classes start.
export const METHODS = {
  round: "Round numbers",
  jenks: "Natural breaks (Jenks)",
  quantile: "Quantile (equal count)",
  equal: "Equal interval",
  log: "Logarithmic",
  sd: "Standard deviation",
};

const inner = k => Array.from({ length: k - 1 }, (_, i) => i + 1);

// Fisher-Jenks: the exact split with the least variance inside classes. The best cut only ever moves
// right as values are added, so each pass can halve its search instead of trying every pair.
export function jenks(v, k) {
  const n = v.length, sum = new Float64Array(n + 1), sq = new Float64Array(n + 1), mid = v[n >> 1];
  for (let i = 0; i < n; i++) { const x = v[i] - mid; sum[i + 1] = sum[i] + x; sq[i + 1] = sq[i] + x * x; }
  const spread = (a, b) => { const s = sum[b] - sum[a]; return sq[b] - sq[a] - s * s / (b - a); }; // values a to b-1
  let best = Float64Array.from({ length: n + 1 }, (_, i) => i ? spread(0, i) : 0); const from = [];
  for (let c = 1; c < k; c++) {
    const next = new Float64Array(n + 1).fill(Infinity), cut = new Int32Array(n + 1);
    const solve = (lo, hi, a, b) => {
      if (lo > hi) return;
      const m = (lo + hi) >> 1;
      for (let i = Math.max(a, c), end = Math.min(b, m - 1); i <= end; i++) { const t = best[i] + spread(i, m); if (t < next[m]) { next[m] = t; cut[m] = i; } }
      solve(lo, m - 1, a, cut[m]); solve(m + 1, hi, cut[m], b);
    };
    solve(c + 1, n, c, n - 1); from.push(cut); best = next;
  }
  const out = []; for (let c = k - 2, end = n; c >= 0; c--) { end = from[c][end]; out.unshift(v[end]); }
  return out;
}

export function cuts(v, method, k) {
  if (v.length < 2) return [];
  const lo = v[0], hi = v.at(-1), n = v.length;
  let at;
  if (method === "jenks") at = jenks(v, Math.min(k, new Set(v).size));
  else if (method === "quantile") at = inner(k).map(i => v[Math.round(n * i / k)]);
  else if (method === "equal") at = inner(k).map(i => lo + (hi - lo) * i / k);
  else if (method === "log") { const low = Math.max(v[Math.floor(n * .02)], hi / 1000); at = inner(k).map(i => low * (hi / low) ** (i / k)); } // a stray near-zero would take every class
  else if (method === "sd") { const mean = v.reduce((a, b) => a + b, 0) / n, sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / n); at = inner(k).map(i => mean + (i - k / 2) * sd); }
  return [...new Set(at)].filter(x => x > lo && x <= hi);
}
