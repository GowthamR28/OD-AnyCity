import * as maplibregl from "./vendor/maplibre-gl.mjs";
import { TerraDraw, TerraDrawPolygonMode, TerraDrawSelectMode } from "./vendor/terra-draw.js";
import { TerraDrawMapLibreGLAdapter } from "./vendor/terra-draw-maplibre.js";
import { style } from "./basemap.js";
import { METHODS, cuts } from "./classes.js";
import { addCity } from "./addcity.js";
import { FlowLayer, slow, zoomWidth } from "./flows.js";

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const num = x => Math.round(x).toLocaleString("en-IN");
const pct = x => `${Math.round(x * 100)}%`;
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const calm = () => slow || reduced.matches; // the view jumps instead of gliding

// Orange to deep red is only ever commuters, in fixed classes of width and colour. Blue is only ever the selection.
const hex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
const mix = (stops, t) => { const p = Math.min(stops.length - 1.001, Math.max(0, t) * (stops.length - 1)), i = Math.floor(p); return stops[i].map((a, q) => a + (stops[i + 1][q] - a) * (p - i)); };
const FLOWS = ["#ea8a35", "#dc5f28", "#bf3a22", "#92231f", "#5e1419"].map(hex), WIDTHS = [1, 1.6, 2.6, 4.2, 6.4].map(w => [w]);
let FLOW = FLOWS, WIDTH = WIDTHS.flat(); // the ramps above, spread over the chosen number of classes
const SHADE = ["#f8f9fa", "#bccad3"].map(hex); // stays light so the lines read over it
const HEAT = ["#fbe6d0", "#f7c893", "#f0994f", "#cf4f26", "#7d1b1c"].map(hex); // zone totals: same family as the lines, light enough at the low end for labels
const CELL = ["#ffffff", "#fbe3cd", "#efa763", "#d65a28", "#5e1419"].map(hex);
// Pale enough for dark figures on every cell.
const SHEET = ["#ffffff", "#fdf0e4", "#f9d6b5", "#f0ae74"].map(hex);
const PICK = "#0b5fc4", GROUND = hex("#edf0f1"), css = c => `rgb(${c.map(Math.round)})`;

const S = {
  cities: [], city: null, set: null, sets: [], sketch: {}, zones: null, label: "", res: null, names: [], n: 0, od: null, km: null, area: [],
  out: null, arr: null, zone: null, pair: null, dir: "out", lo: 0, hi: 0, max: 0, top: 80, tint: [],
  participation: null, jobs: {}, shown: [], find: "",
  view: "map", table: "corridors", sort: { corridors: ["od", -1], zones: ["jobs", -1] }, shade: "jobs", mode: "lines", per: "km", method: "round", count: 5, order: "west", cells: "numbers", off: new Set(),
};

/* ---------- map ---------- */
const map = new maplibregl.Map({
  container: "map", style, center: [77.59, 12.97], zoom: 9.6, maxPitch: 65, minZoom: 4,
  attributionControl: { compact: true }, canvasContextAttributes: { antialias: !slow },
  ...(slow && { fadeDuration: 0, pixelRatio: 1 }),
});
let flows = new FlowLayer(), builder = null;
flows.playing = !reduced.matches; flows.onchange = () => { if (S.res) drawLegend(); };
const empty = { type: "FeatureCollection", features: [] };
const ready = new Promise(done => map.once("style.load", () => {
  map.addSource("zones", { type: "geojson", data: empty });
  const on = (k, a, b) => ["case", ["boolean", ["feature-state", k], false], a, b];
  map.addLayer({ id: "zone-fill", type: "fill", source: "zones", paint: { "fill-color": ["to-color", ["feature-state", "tint"], "#f8f9fa"], "fill-opacity": .85 } }, "minor");
  map.addLayer({ id: "zone-line", type: "line", source: "zones", paint: { "line-color": "#a7b2ba", "line-width": ["interpolate", ["linear"], ["zoom"], 9, .35, 13, 1] } }, "suburb");
  map.addLayer(flows, "suburb");
  map.addSource("hubs", { type: "geojson", data: empty });
  map.addLayer({ id: "hubs", type: "circle", source: "hubs", paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 9, ["*", ["get", "r"], .8], 13, ["*", ["get", "r"], 1.7]], "circle-color": "#fff", "circle-stroke-color": "#3a1216", "circle-stroke-width": ["interpolate", ["linear"], ["get", "r"], 1.5, 1, 6, 2] } }, "suburb");
  map.addLayer({ id: "zone-pick", type: "line", source: "zones", layout: { "line-join": "round" }, paint: { "line-color": on("sel", PICK, "#1d2730"), "line-width": on("sel", 2.5, 1.5), "line-opacity": on("sel", 1, on("hover", 1, 0)) } }, "suburb");
  map.addLayer({ id: "zone-tower", type: "fill-extrusion", source: "zones", layout: { visibility: "none" }, paint: { "fill-extrusion-color": on("sel", PICK, ["to-color", ["feature-state", "tint"], "#f8f9fa"]), "fill-extrusion-height": 0, "fill-extrusion-opacity": 1 } }, "suburb");
  map.setLight({ anchor: "viewport", color: "#fff", intensity: .3 });
  done();
}));
map.addControl(new maplibregl.ScaleControl({ maxWidth: 90 }), "bottom-right");
map.on("zoomend", () => { if (S.res) drawLegend(); });
map.on("rotate", () => { $("north").hidden = Math.abs(map.getBearing()) < 1; });
const narrow = matchMedia("(max-width: 760px)");
map.once("idle", () => document.querySelector(".maplibregl-ctrl-attrib").classList.remove("maplibregl-compact-show"));
// The browser can take the graphics context away (many tabs, a driver reset). MapLibre rebuilds its own layers, not ours.
let redrawn = null, marked = [], ends = [], hovered = null;
map.on("webglcontextlost", () => { redrawn ??= busy("Redrawing the map"); });
map.on("webglcontextrestored", function again() {
  if (!map.getSource("zones") || !map.getLayer("suburb")) { setTimeout(again, 100); return; }
  if (map.getLayer("flows")) map.removeLayer("flows");
  const old = flows; flows = new FlowLayer(); flows.playing = old.playing; flows.lift = flows.liftTo = old.liftTo;
  map.addLayer(flows, "hubs"); flows.onchange = old.onchange;
  layers();
  if (S.res) { marked = []; mark(); shadeZones(); drawFlows(false); }
  redrawn?.(); redrawn = null;
});
let moved = false; // once the user moves the map, resizing the window leaves their view alone
map.on("movestart", e => { if (e.originalEvent && e.originalEvent.type !== "resize") moved = true; });
map.on("resize", () => { if (!moved && !draw && S.res) fit(false); });
function bounds(fc) {
  const b = new maplibregl.LngLatBounds();
  const walk = c => typeof c[0] === "number" ? b.extend(c) : c.forEach(walk);
  fc.features.forEach(f => walk(f.geometry.coordinates));
  return b;
}
// How much of the window the islands cover, so nothing the user asked for lands underneath one.
function clear() {
  const { clientWidth: W, clientHeight: H } = map.getContainer(), over = $("inspect").offsetHeight || $("legend").offsetHeight;
  if (W <= 460) return { top: 66, bottom: Math.min(H * .6, over + 74), left: 14, right: 56 };
  if (narrow.matches) return S.zone !== null || S.pair !== null ? { top: 66, bottom: Math.min(H * .55, over + 22), left: 16, right: 60 } : { top: 66, bottom: 66, left: Math.min(90, W * .12), right: 60 };
  return { top: 70, bottom: 30, left: Math.min(290, W * .24), right: $("panel").hidden && $("builder").hidden ? 80 : 420 };
}
function fit(animate = true) {
  if (!S.zones) return;
  moved = false;
  map.fitBounds(bounds(S.zones), {
    padding: clear(), pitch: flows.liftTo ? 50 : 0, bearing: flows.liftTo ? -14 : 0,
    duration: animate && !calm() ? 900 : 0,
  });
}

/* ---------- requests ---------- */
let busyCount = 0;
function busy(text) {
  busyCount++; $("busy").textContent = text; $("busy").hidden = false;
  return () => { if (!--busyCount) $("busy").hidden = true; };
}
function fail(message) { $("alert").firstElementChild.textContent = message; $("alert").hidden = false; }
async function api(path, options) {
  let r;
  try { r = await fetch(path, options); }
  catch (e) { if (e.name === "AbortError") throw e; throw new Error("The server did not answer. Check your connection and try again."); }
  if (!r.ok) {
    const d = await r.json().then(j => j.detail, () => null);
    throw new Error(typeof d === "string" ? d : "The server could not finish this request. Try again.");
  }
  return r.json();
}

let running;
async function estimate({ fresh = false } = {}) {
  running?.abort();
  const mine = running = new AbortController();
  const done = busy(`Estimating trips between ${num(S.zones.features.length)} zones`);
  document.body.classList.add("pending"); $("export").disabled = true;
  try {
    const res = await api("api/estimate", {
      method: "POST", signal: mine.signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({ city: S.city.id, zones: S.zones, participation: S.participation, jobs: S.jobs }),
    });
    accept(res, fresh);
    $("alert").hidden = true;
    return true;
  } catch (e) {
    if (e.name !== "AbortError") fail(e.message);
    return false;
  } finally {
    done();
    if (running === mine) { document.body.classList.remove("pending"); $("export").disabled = !S.res; }
  }
}

function accept(res, fresh) {
  const n = res.n, od = Float32Array.from(res.od), km = new Float32Array(n * n), out = new Float64Array(n), arr = new Float64Array(n);
  const R = Math.PI / 180;
  let max = 0;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const [x1, y1] = res.points[i], [x2, y2] = res.points[j], k = i * n + j;
    km[k] = Math.hypot((x2 - x1) * Math.cos((y1 + y2) / 2 * R), y2 - y1) * 111.2;
    out[i] += od[k]; arr[j] += od[k];
    if (i !== j && od[k] > 0) max = Math.max(max, km[k]);
  }
  Object.assign(S, { res, n, od, km, out, arr, participation: res.participation });
  if (fresh) {
    S.max = Math.max(1, Math.ceil(max)); S.lo = 0; S.hi = S.max; S.zone = S.pair = null; S.find = $("find").value = "";
    rankNames();
    // Start with what the eye can follow; the slider shows more.
    const { list, sum } = choose(400); let t = 0, c = 0;
    while (c < list.length && t < sum * .4) t += od[list[c++]];
    S.top = Math.min(Math.max(c, 60), 400); $("top").value = fromTop(S.top);
  }
  document.body.classList.remove("loading"); $("export").disabled = false; $("legend").hidden = !!draw; $("zoneset").disabled = false;
  render(fresh);
}

/* ---------- which lines to show ---------- */
function choose(limit, useZone = true, sorted = true) {
  const { n, od, km, zone, dir } = S, keep = []; let sum = 0;
  const all = S.hi >= S.max;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const k = i * n + j;
    if (i === j || od[k] < .5 || km[k] < S.lo || (!all && km[k] > S.hi)) continue;
    if (useZone && zone !== null && !((dir !== "in" && i === zone) || (dir !== "out" && j === zone))) continue;
    keep.push(k); sum += od[k];
  }
  const available = keep.length;
  if (!sorted) return { list: keep, available, sum };
  if (available > limit) {
    const v = Float32Array.from(keep, k => od[k]).sort(), cut = v[available - limit];
    const top = keep.filter(k => od[k] >= cut);
    return { list: top.sort((a, b) => od[b] - od[a]).slice(0, limit), available, sum };
  }
  return { list: keep.sort((a, b) => od[b] - od[a]), available, sum };
}

// Volume classes, as on any flow map: a few round breaks, each with its own width and colour.
let breaks = [0], topFlow = 1;
const ROUND = Array.from({ length: 8 }, (_, e) => [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 7, 8].map(m => m * 10 ** e)).flat().filter(v => v % 1 === 0);
const stepOf = v => { let c = 0; while (c + 1 < breaks.length && v >= breaks[c + 1]) c++; return c + FLOW.length - breaks.length; };
const flowColour = v => FLOW[stepOf(v)];
function classify(list) {
  const { od } = S, low = list.length ? od[list.at(-1)] : 0;
  topFlow = list.length ? od[list[0]] : 1;
  // Round numbers: few heavy corridors, many light ones, nearest to the top 2, 8, 25 and 55 percent.
  const near = v => ROUND.reduce((a, b) => Math.abs(b - v) < Math.abs(a - v) ? b : a), k = S.count, shares = k === 5 ? [.55, .25, .08, .02] : Array.from({ length: k - 1 }, (_, i) => (1 - (i + 1) / k) ** 2.6);
  const cut = (S.method === "round" ? [...new Set(shares.map(q => near(od[list[Math.floor(list.length * q)]] ?? 0)))] : cuts(list.map(q => od[q]).reverse(), S.method, k)).filter(v => v > low && v <= topFlow).sort((a, b) => a - b);
  for (let i = cut.length - 1; i >= 0; i--) if (!list.some(k => od[k] >= cut[i] && od[k] < (cut[i + 1] ?? Infinity))) cut.splice(i, 1); // no empty classes
  if (FLOW.length !== k) {
    const at = Array.from({ length: k }, (_, i) => i / (k - 1));
    FLOW = at.map(t => mix(FLOWS, t)); WIDTH = at.map(t => mix(WIDTHS, t)[0]); breaks = []; drawFades();
  }
  const next = [Math.floor(low), ...cut];
  if (String(next) !== String(breaks)) { breaks = next; S.off.clear(); }
}
function drawFlows(redraw) {
  const { list, sum } = choose(S.top), { n, od, km, pair } = S;
  classify(list); S.all = list;
  const on = list.filter(k => !S.off.has(stepOf(od[k])));
  S.shown = pair !== null && !on.includes(pair) ? [...on, pair] : on;
  const items = S.shown.map(k => {
    let c = flowColour(od[k]);
    if (pair !== null) c = k === pair ? hex(PICK) : c.map((x, q) => x * .28 + GROUND[q] * .72);
    return { a: S.res.points[Math.floor(k / n)], b: S.res.points[k % n], w: k === pair ? Math.max(5, WIDTH[stepOf(od[k])]) : WIDTH[stepOf(od[k])], trips: od[k], quiet: pair !== null && k !== pair, km: km[k], rgb: c.map(x => x / 255), k };
  }).reverse();
  if (pair !== null) items.sort((a, b) => (a.k === pair) - (b.k === pair));
  flows.set(items, redraw);
  // A ring at the main places where the shown lines arrive, sized by those trips.
  const into = new Map(); for (const k of pair !== null ? [pair] : on) into.set(k % n, (into.get(k % n) ?? 0) + od[k]);
  const most = Math.max(...into.values(), 1);
  map.getSource("hubs").setData({ type: "FeatureCollection", features: [...into].filter(([, v]) => v > most * .2).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([z, v]) => ({ type: "Feature", properties: { r: 1 + 4 * Math.sqrt(v / most) }, geometry: { type: "Point", coordinates: S.res.points[z] } })) });
  const share = list.reduce((t, k) => t + od[k], 0) / (sum || 1);
  $("top-out").textContent = list.length === 1 ? "1 corridor" : `Top ${num(list.length)} corridors`;
  $("top-share").textContent = list.length ? `${share > .995 ? "All" : share < .01 ? "Under 1%" : pct(share)} of the trips ${S.zone === null ? "between zones" : { out: "leaving", in: "arriving in", both: "to and from" }[S.dir] + " " + S.names[S.zone]}` : "";
  $("top").setAttribute("aria-valuetext", `${$("top-out").textContent}, ${$("top-share").textContent}`); $("top").style.setProperty("--at", `${$("top").value}%`);
  $("x-lines").textContent = `${num(S.shown.length)}, GeoJSON`;
  drawLegend();
}

/* ---------- legend ---------- */
let legendRows = [];
// One line, drawn the way the map draws it: faint and thin at home, solid at work.
const drawFades = () => { $("fades").innerHTML = FLOW.map((c, i) => `<linearGradient id="f${i}"><stop stop-color="${css(c)}" stop-opacity=".12"/><stop offset=".85" stop-color="${css(c)}"/></linearGradient>`).join(""); };
drawFades();
const stroke = (c, W, w = WIDTH[c]) => `<svg viewBox="0 0 ${W} 12" aria-hidden="true"><path d="M0 ${6 - w * .23}L${W} ${6 - w / 2}V${6 + w / 2}L0 ${6 + w * .23}z" fill="url(#f${c})"/></svg>`;
function drawLegend() {
  const count = new Map(); for (const k of S.all ?? []) { const c = stepOf(S.od[k]); count.set(c, (count.get(c) ?? 0) + 1); }
  legendRows = breaks.map((from, i) => {
    const c = i + FLOW.length - breaks.length, to = breaks[i + 1];
    return { c, w: Math.max(.8, WIDTH[c] * zoomWidth(map.getZoom())), colour: css(FLOW[c]), n: count.get(c) ?? 0, text: to === undefined ? i ? `${num(from)} or more` : num(topFlow) : i ? `${num(from)} to ${num(to)}` : `Under ${num(to)}` };
  }).reverse().filter(r => r.n);
  $("classes").innerHTML = legendRows.map(r => `<button data-class="${r.c}" aria-pressed="${!S.off.has(r.c)}" title="${S.off.has(r.c) ? "Show" : "Hide"} these corridors">${stroke(r.c, 40, r.w)}<span>${r.text}</span><span>${num(r.n)}</span></button>`).join("")
    || `<p>No corridors match these filters.</p>`;
  const note = `Faint end is home, solid end is work.${flows.unit ? ` Each dot is about ${num(flows.unit)} commuter${flows.unit === 1 ? "" : "s"}.` : ""}`;
  if (legendRows.length) $("classes").innerHTML += `<p>${note}</p>`; $("note").textContent = note; // a small window shows it under Lines and shading
  $("engine").textContent = `Drawn with ${flows.engine === "WebGPU" ? "WebGPU" : "WebGL, as this browser offers no WebGPU"}.`;
  if (S.mode !== "lines") $("heat").innerHTML = heatRows.map(r => `<li><i style="background:${r.colour}"></i><span>${r.text}</span><span>${num(r.n)}</span></li>`).join("");
  $("heat-note").textContent = `${S.mode === "lines" ? "" : TRIPS[S.mode].where}${flows.liftTo ? " Taller is more." : ""}${S.method === "round" ? "" : " Classes fit this map only."}`;
  $("shades").innerHTML = S.shade ? `<span>0</span><i style="background:linear-gradient(90deg,${css(SHADE[0])},${css(SHADE[1])})"></i><span>${num(shadeMax)}+</span>` : "";
}
$("classes").onclick = e => {
  const b = e.target.closest("[data-class]"); if (!b) return;
  const c = +b.dataset.class; S.off.has(c) ? S.off.delete(c) : S.off.add(c);
  drawFlows(false); $("classes").querySelector(`[data-class="${c}"]`)?.focus();
};

let shadeMax = 1;
function ringArea(r) { let a = 0; const k = Math.cos(r[0][1] * Math.PI / 180) * 111.32 * 110.57; for (let i = 0; i < r.length - 1; i++) a += r[i][0] * r[i + 1][1] - r[i + 1][0] * r[i][1]; return Math.abs(a / 2) * k; }
const areaOf = g => (g.type === "Polygon" ? [g.coordinates] : g.coordinates).reduce((t, p) => t + p.reduce((s, r, i) => s + (i ? -1 : 1) * ringArea(r), 0), 0);
function shadeZones() {
  const set = tall => S.tint.forEach((tint, z) => map.setFeatureState({ source: "zones", id: z }, { tint, tall: tall?.[z] ?? 0 }));
  if (S.mode !== "lines") { S.tint = heat(); set(S.tall); return; }
  const count = z => S.shade === "jobs" ? arrivals(z) : S.shade ? workers(z) : 0;
  const d = S.area.map((a, z) => count(z) / Math.max(a, .01)), sorted = [...d].sort((a, b) => a - b);
  const raw = sorted[Math.floor(sorted.length * .95)] || 1, unit = 10 ** Math.floor(Math.log10(raw));
  shadeMax = Math.max(1, Math.round(raw / unit) * unit);
  S.tint = d.map(v => S.shade ? css(mix(SHADE, Math.min(1, v / shadeMax))) : "#fff"); set();
}

/* ---------- production and attraction ---------- */
// Production is every commute that starts in a zone, attraction every one that ends there, including trips to and from the rest of the city.
const TRIPS = { prod: { name: "Production", of: z => workers(z), verb: "start here", where: "Trips to work, counted where people live." }, attr: { name: "Attraction", of: z => jobsIn(z), verb: "end here", where: "Trips to work, counted where the jobs are." } };
const per = (v, z) => S.per === "km" ? v / Math.max(S.area[z], .01) : v;
let steps = [], heatRows = [];
// With round numbers both maps share one set of classes, so switching between them compares like with like.
// The other methods describe one set of values, so they fit the map on show. Heights always share one scale.
function heat() {
  const zones = S.names.map((_, z) => z), value = zones.map(z => per(TRIPS[S.mode].of(z), z)), both = [...zones.map(z => per(workers(z), z)), ...zones.map(z => per(jobsIn(z), z))].sort((a, b) => a - b);
  const round = v => { const u = 10 ** Math.floor(Math.log10(v)); return Math.round(v / u * 2) / 2 * u; };
  const k = S.count, shares = k === 5 ? [.3, .55, .78, .93] : Array.from({ length: k - 1 }, (_, i) => 1 - (1 - (i + 1) / k) ** 1.6);
  steps = [0, ...S.method === "round" ? new Set(shares.map(q => both[Math.floor((both.length - 1) * q)]).filter(v => v >= 1).map(round)) : cuts([...value].sort((a, b) => a - b), S.method, k)];
  const at = v => { let i = steps.length - 1; while (i && v < steps[i]) i--; return i; }, ink = i => css(mix(HEAT, steps.length < 2 ? .5 : i / (steps.length - 1)));
  const n = steps.map(() => 0); value.forEach(v => n[at(v)]++);
  heatRows = steps.map((from, i) => ({ colour: ink(i), n: n[i], text: i === steps.length - 1 ? i ? `${num(from)} or more` : "All zones" : i ? `${num(from)} to ${num(steps[i + 1])}` : `Under ${num(steps[1])}` })).reverse();
  const b = bounds(S.zones), wide = new maplibregl.LngLat(b.getWest(), b.getSouth()).distanceTo(b.getNorthEast()), top = both.at(-1) || 1;
  S.tall = value.map(v => v / top * wide * .27);
  return value.map(v => ink(at(v)));
}
const solid = () => S.mode !== "lines" && !!flows.liftTo;
// The one place that decides which layers are on the map.
function layers() {
  const off = draw || builder?.open, lines = !off && S.mode === "lines", flat = !off && !solid();
  for (const [l, on] of [["flows", lines], ["hubs", lines], ["zone-fill", flat], ["zone-pick", flat], ["zone-tower", !off && solid()]]) if (map.getLayer(l)) map.setLayoutProperty(l, "visibility", on ? "visible" : "none");
  flows.show(lines);
}
let rising = 0;
function rise() {
  cancelAnimationFrame(rising);
  const set = k => map.setPaintProperty("zone-tower", "fill-extrusion-height", ["*", ["coalesce", ["feature-state", "tall"], 0], k]), t0 = performance.now();
  if (!solid() || calm()) { set(1); return; }
  const go = () => { const t = Math.min(1, (performance.now() - t0) / 800); set(1 - (1 - t) ** 4); if (t < 1) rising = requestAnimationFrame(go); }; go();
}
function setMode(mode) {
  if (mode === S.mode) return;
  if (mode !== "lines" && S.pair !== null) pickPair(S.pair);
  const before = solid(); S.mode = mode; document.body.classList.toggle("heat", mode !== "lines");
  document.querySelector(`[name=mode][value=${mode}]`).checked = true;
  hideTip(); layers(); nameTilt(); if (!S.res) return;
  shadeZones(); if (!before) rise(); if (mode === "lines" && S.stale) { S.stale = false; drawFlows(false); } else drawLegend();
  if (mode !== "lines" && S.panel === "corridors") openPanel("zones"); else drawTable();
}
const nameTilt = () => rename($("tilt"), S.mode === "lines" ? flows.liftTo ? "Show flows flat" : "Show flows in 3D" : flows.liftTo ? "Show zones flat" : "Show zones as 3D heights");
document.querySelectorAll("[name=mode]").forEach(r => r.onchange = () => setMode(r.value));
$("method").innerHTML = Object.entries(METHODS).map(([k, t]) => `<option value="${k}">${t}</option>`).join("");
for (const [id, key] of [["method", "method"], ["count", "count"]]) $(id).onchange = e => {
  S[key] = id === "count" ? +e.target.value : e.target.value; if (!S.res) return;
  if (S.mode === "lines") drawFlows(false); else { shadeZones(); classify(S.all); S.stale = true; drawLegend(); }
  drawTable(); drawInspect();
};
document.querySelectorAll("[name=per]").forEach(r => r.onchange = () => { S.per = r.value; if (S.res) { shadeZones(); rise(); drawLegend(); drawTable(); } });

/* ---------- trip length ---------- */
function drawProfile() {
  const { n, od, km, max, zone, dir } = S, width = Math.max(1, Math.ceil(max / 28)), bins = new Float64Array(Math.ceil(max / width));
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    if (i === j || (zone !== null && !((dir !== "in" && i === zone) || (dir !== "out" && j === zone)))) continue;
    bins[Math.min(bins.length - 1, Math.floor(km[i * n + j] / width))] += od[i * n + j];
  }
  // Half of the trips shown here are shorter than this.
  let pairs = [], all = 0;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { const k = i * n + j; if (i !== j && od[k] > 0 && (zone === null || (dir !== "in" && i === zone) || (dir !== "out" && j === zone))) { all += od[k]; pairs.push(k); } }
  const fine = new Float64Array(Math.ceil(max * 10) + 2); for (const k of pairs) fine[Math.floor(km[k] * 10)] += od[k];
  let run = 0, m = 0; while (m < fine.length && run + fine[m] < all / 2) run += fine[m++];
  S.half = all ? (m + 1) / 10 : null;
  const top = Math.max(...bins, 1);
  $("bars").innerHTML = [...bins].map((v, b) => {
    const lo = b * width, off = lo + width <= S.lo || lo >= S.hi;
    return `<i class="${off ? "off" : ""}" title="${lo} to ${lo + width} km: ${num(v)} commuters" style="--h:${(v / top * 100).toFixed(1)}%"></i>`;
  }).join("");
  for (const id of ["kmin", "kmax"]) { $(id).max = max; $(id).min = 0; }
  $("kmin").value = S.lo; $("kmax").value = S.hi;
  const t = document.querySelector(".dual .track").style;
  t.setProperty("--a", `${S.lo / max * 100}%`); t.setProperty("--b", `${S.hi / max * 100}%`);
  $("axis").innerHTML = S.lo === 0 && S.hi === max ? `<span>0</span><span>${Math.round(max / 2)}</span><span>${max} km</span>` : `<span>Showing trips of ${S.lo} to ${S.hi} km</span><button class="link" data-act="all-km">Show all</button>`;
  drawFinding();
}

/* ---------- totals and inputs ---------- */
const arrivals = z => S.arr[z] + S.res.from_rest[z];
// The balancing step stops within a fraction of a percent, so show a count the user set as they set it.
const jobsIn = z => S.jobs[z] ?? arrivals(z);
const workers = z => S.out[z] + S.res.to_rest[z];
function drawFinding() {
  const who = S.zone === null ? "" : { out: ` leaving ${S.names[S.zone]}`, in: ` arriving in ${S.names[S.zone]}`, both: ` to and from ${S.names[S.zone]}` }[S.dir];
  // With a handful of zones a typical distance says nothing.
  $("profile").hidden = S.n < 5;
  $("finding").textContent = S.half == null ? "" : `Half of the trips${who} are under ${S.half >= 10 ? Math.round(S.half) : S.half.toFixed(1)} km, measured in a straight line between zones.`;
}
function drawSummary() {
  const r = S.res, leave = r.to_rest.reduce((a, b) => a + b, 0), enter = r.from_rest.reduce((a, b) => a + b, 0), here = esc(S.city.name);
  const rest = leave + enter > r.total * .02, across = pct(1 - r.internal / (r.total || 1)), rough = r.covered < .9 ? `${pct(r.covered)} of this area is modelled` : r.small ? `${num(r.small)} small zones` : "";
  $("status").innerHTML = `<b>${num(r.total)}</b><span>commuters a day${rest ? " within these zones" : ""}, modelled</span>${rough ? `<button data-act="limits">${rough}</button>` : ""}`;
  $("facts").innerHTML = (rest ? `<dt>Stay within these zones</dt><dd>${num(r.total)}</dd><dt>Leave for the rest of ${here}</dt><dd>${num(leave)}</dd><dt class="sum">Workers living here</dt><dd class="sum">${num(r.total + leave)}</dd><dt>Arrive from the rest of ${here}</dt><dd>${num(enter)}</dd>` : `<dt>Commuters a day, modelled</dt><dd>${num(r.total)}</dd>`)
    + `<dt>Trips inside the same zone</dt><dd>${num(r.internal)}</dd><dt>Work in another zone</dt><dd>${across}</dd><dt>Average trip</dt><dd>${r.mean_km.toFixed(1)} km</dd>`;
  drawFinding(); drawSets();
}
const ownLabel = c => c.example.replace(/^\d+ /, "");
const zoneCount = n => `${num(n)} ${n === 1 ? "zone" : "zones"}`;
function drawSets() {
  $("zoneset").firstElementChild.textContent = `${S.label}, ${zoneCount(S.n)}`;
  const { fields, field } = S.set;
  $("sets").innerHTML = S.sets.map((s, i) => s.city === S.city.id ? `<button data-set="${i}" aria-current="${s === S.set}"><b>${esc(s.label)}</b><span>${zoneCount(s.fc.features.length)}</span></button>` : "").join("")
    + (S.sets.some(s => s.own && s.city === S.city.id) ? "" : `<button data-own><b>${esc(ownLabel(S.city))}</b><span>${zoneCount(parseInt(S.city.example))}</span></button>`)
    + (S.set.own || S.n < 5 ? "" : `<button data-model><b>Run the model on these zones</b><span>New city</span></button>`)
    + (fields && Object.keys(fields).length ? `<label>Field with the zone names<select id="field">${field ? "" : "<option value=''>Numbered zones</option>"}${Object.keys(fields).map(f => `<option ${f === field ? "selected" : ""}>${esc(f)}</option>`).join("")}</select></label>` : "");
  $("x-matrix").textContent = `${num(S.n)} × ${num(S.n)}, CSV`;
}
for (const [menu, button] of [["sets", "zoneset"], ["uploads", "upload"], ["exports", "export"]]) $(menu).addEventListener("beforetoggle", () => {
  const r = $(button).getBoundingClientRect(); $(menu).style.left = `${Math.max(8, Math.min(r.left - 4, innerWidth - 288))}px`; $(menu).style.top = `${r.bottom + 10}px`;
});
$("sets").addEventListener("click", e => { const b = e.target.closest("button"); if (!b) return; $("sets").hidePopover(); if ("model" in b.dataset) { builder.start({ fc: S.zones, numbers: S.set.numbers, name: S.label.replace(/\.\w+$/, ""), km2: S.area.reduce((a, x) => a + x, 0) }); return; } if (!b.dataset.set) { setCity(S.city.id); return; } const s = S.sets[b.dataset.set]; if (s !== S.set) setZones(s); });
$("sets").addEventListener("change", e => {
  if (e.target.id !== "field" || !e.target.value) return;
  const s = S.set, names = s.fields[s.field = e.target.value];
  s.fc.features.forEach((f, i) => { f.properties.name = names[i]; S.zones.features[i].properties.name = names[i]; });
  S.names = names.map(String); rankNames(); render(); $("field")?.focus();
});
function drawInputs() {
  const c = S.city, jobs = Object.entries(S.jobs);
  $("part").value = Math.round(S.participation * 100);
  inputError("part");
  $("part-note").textContent = `${pct(c.participation)} in ${c.participation_source}. This sets the total.`;
  $("reset-inputs").hidden = S.participation === c.participation;
  $("jobs-set").innerHTML = jobs.length ? `<h3>Job counts you set</h3><ul>${jobs.map(([z, v]) => `<li><span>${esc(S.names[z])}: ${num(v)}</span><button class="link" data-reset-job="${z}">Remove</button></li>`).join("")}</ul>` : "";
  const r = S.res;
  $("about").innerHTML = `${r.covered < .9 ? `<li class="now">Only ${pct(r.covered)} of this area has model data. Zones outside it read too low.</li>` : ""}
    ${r.small ? `<li class="now">${r.small === S.n ? "These zones are" : `${num(r.small)} of ${num(S.n)} zones are`} ${c.kind === "zones" ? "smaller than the zones the model ran on" : `close to or below the model's ${c.cell_km2} km² grid`}, so trips inside them are missing or low, and trips to close neighbours are rough.</li>` : ""}
    ${c.population_source ? `<li>Population is from ${esc(c.population_source)}.</li>` : ""}
    <li>Only home to work travel is included.</li>`;
}

/* ---------- selected zone or corridor ---------- */
const close = act => `<button class="icon" data-act="${act}" aria-label="Clear selection" data-tip="Clear selection"><svg><use href="#i-close"/></svg></button>`;
function drawInspect() {
  const { n, od, zone: z, pair: k } = S;
  if (k !== null) {
    const i = Math.floor(k / n), j = k % n, go = od[k], back = od[j * n + i], m = Math.max(go, back, 1), a = esc(S.names[i]), b = esc(S.names[j]);
    const rib = (v, y, flip, c) => { const w = 1.5 + v / m * 9, p = flip ? [120, 0] : [0, 120]; return `<path d="M${p[0]} ${y - w * .225}L${p[1]} ${y - w / 2}V${y + w / 2}L${p[0]} ${y + w * .225}z" fill="${c}"/>`; };
    $("inspect").innerHTML = i === j
      ? `<div class="inspect-top"><h3>${num(go)} trips inside ${a}</h3>${close("clear-pair")}</div>`
      : `<div class="inspect-top"><h3>${num(go)} commuters a day</h3>${close("clear-pair")}</div>
        <div class="two"><span>${a}</span><svg viewBox="0 0 120 48" role="img" aria-label="${num(go)} from ${a} to ${b}, ${num(back)} back the other way"><text x="60" y="11">${num(go)}</text>${rib(go, 19, false, PICK)}${rib(back, 31, true, css(FLOW[2]))}<text x="60" y="47">${num(back)}</text></svg><span>${b}</span></div>`;
    $("inspect").innerHTML += `<dl class="facts">${i === j ? "" : `<dt>Straight-line distance</dt><dd>${S.km[k].toFixed(1)} km</dd>`}<dt>Share of workers living in ${a}</dt><dd>${(go / (workers(i) || 1) * 100).toFixed(1)}%</dd><dt>Share of jobs in ${b}</dt><dd>${(go / (arrivals(j) || 1) * 100).toFixed(1)}%</dd></dl>`;
    return;
  }
  if (z === null) { $("inspect").innerHTML = ""; return; }
  const seg = [["out", "Leaving"], ["in", "Arriving"], ["both", "Both"]];
  $("inspect").innerHTML = `<div class="inspect-top"><h3>${esc(S.names[z])}</h3>${close("clear-zone")}</div>
    <dl class="facts"><dt>Residents</dt><dd>${num(S.res.population[z])}</dd><dt>Workers living here</dt><dd>${num(workers(z))}</dd><dt>Jobs here</dt><dd>${num(jobsIn(z))}</dd><dt>Trips inside this zone</dt><dd>${num(od[z * n + z])}</dd></dl>
    <div class="seg" role="radiogroup" aria-label="Commuters to show">${seg.map(([v, t]) => `<label><input type="radio" name="dir" value="${v}" ${S.dir === v ? "checked" : ""}><span>${t}</span></label>`).join("")}</div>
    <form class="jobs"><label for="jobs">Correct the job count</label><input type="text" id="jobs" inputmode="numeric" autocomplete="off" value="${num(jobsIn(z))}"><button class="btn">Set</button></form><p class="err" id="jobs-err" role="alert" hidden></p>
    ${z in S.jobs ? `<p class="muted">Set by you. <button class="link" data-reset-job="${z}">Use the modelled number</button></p>` : ""}`;
}

/* ---------- tables ---------- */
const ROWS = 200;
// Name order is worked out once per zone set: comparing text for every pair takes many seconds on 800 zones.
let rank = [];
const byName = new Intl.Collator(undefined, { numeric: true }).compare;
function rankNames() { rank = []; [...S.names.keys()].sort((a, b) => byName(S.names[a], S.names[b])).forEach((z, i) => { rank[z] = i; }); }
const COLUMNS = {
  corridors: [["line", "", "", 0, 12], ["home", "Home", "", 1, 26], ["work", "Work", "", 1, 26], ["od", "Trips", "n", -1, 22], ["km", "km", "n", -1, 14]],
  zones: [["name", "Zone", "", 1, 52], ["homes", "Workers", "n", -1, 24], ["jobs", "Jobs", "n", -1, 24]],
};
// With one zone selected its own column would repeat down every row, so it goes.
function columns() {
  if (S.table === "zones" || S.zone === null || S.dir === "both") return COLUMNS[S.table];
  const [line, , , ...rest] = COLUMNS.corridors, name = S.names[S.zone];
  return S.dir === "out" ? [line, ["work", `Work, from ${name}`, "", 1, 52], ...rest] : [line, ["home", `Home, to ${name}`, "", 1, 52], ...rest];
}
// The same line as on the map and in the legend.
const ribbon = v => stroke(stepOf(v), 24);
const named = (name, inner = esc(name)) => `<td title="${esc(name)}"${name.length > 18 ? ' style="font-stretch:76%"' : ""}>${inner}</td>`;
function drawTable() {
  const kind = S.table, [key, way] = S.sort[kind], { n, names } = S, q = S.find.trim().toLowerCase();
  const hit = names.map(m => m.toLowerCase().includes(q)), has = z => hit[z], text = (a, b) => rank[a] - rank[b];
  const pick = q || key !== "od" || way > 0;
  let list, total, body;
  if (kind === "corridors") {
    ({ list, available: total } = choose(ROWS, true, !pick));
    if (q) { list = list.filter(k => has(Math.floor(k / n)) || has(k % n)); total = list.length; }
    const by = { od: (a, b) => S.od[a] - S.od[b], km: (a, b) => S.km[a] - S.km[b], home: (a, b) => text(Math.floor(a / n), Math.floor(b / n)) || S.od[b] - S.od[a], work: (a, b) => text(a % n, b % n) || S.od[b] - S.od[a] }[key];
    if (pick) list.sort((a, b) => way * by(a, b));
    const keys = columns().map(c => c[0]);
    body = k => {
      const i = Math.floor(k / n), j = k % n, on = k === S.pair, button = z => `<button tabindex="-1" aria-pressed="${on}" aria-label="${esc(names[i])} to ${esc(names[j])}">${esc(names[z])}</button>`;
      const cells = { home: () => named(names[i], button(i)), line: () => `<td class="line">${ribbon(S.od[k])}</td>`, work: () => named(names[j], keys.includes("home") ? undefined : button(j)), od: () => `<td class="n">${num(S.od[k])}</td>`, km: () => `<td class="n">${S.km[k].toFixed(1)}</td>` };
      return `<tr data-pair="${k}" class="${on ? "on" : ""}">${keys.map(c => cells[c]()).join("")}</tr>`;
    };
  } else {
    list = [...Array(n).keys()].filter(z => !q || has(z)); total = list.length;
    const by = { name: text, homes: (a, b) => workers(a) - workers(b), jobs: (a, b) => arrivals(a) - arrivals(b) }[key];
    list.sort((a, b) => way * by(a, b));
    body = z => `<tr data-zone="${z}" class="${z === S.zone ? "on" : ""}">${named(names[z], `<button tabindex="-1" aria-pressed="${z === S.zone}">${S.shade ? `<i style="background:${S.tint[z]}"></i>` : ""}${esc(names[z])}</button>`)}<td class="n">${num(workers(z))}</td><td class="n">${num(jobsIn(z))}</td></tr>`;
  }
  const arrow = `<svg viewBox="0 0 8 8" aria-hidden="true"><path d="${way > 0 ? "M4 1 8 7H0z" : "M4 7 0 1h8z"}"/></svg>`;
  const head = columns().map(([k, t, c, sortable, w]) => `<th scope="col" class="${c}" style="width:${w}%" ${k === key ? `aria-sort="${way > 0 ? "ascending" : "descending"}"` : ""}>${sortable ? `<button data-sort="${k}" title="${esc(t)}">${k === key ? arrow : ""}${esc(t)}</button>` : `<span class="sr">Size</span>`}</th>`).join("");
  $("table").innerHTML = list.length
    ? `<table><thead><tr>${head}</tr></thead><tbody>${list.slice(0, ROWS).map(body).join("")}</tbody></table>${total > ROWS ? `<p class="after">First ${ROWS} of ${num(total)}. Export has all of them.</p>` : ""}`
    : `<p class="after">${q ? `Nothing matches “${esc(S.find)}”.` : n < 2 ? "Add at least two zones to see corridors." : "No corridors in this trip length range."}</p>`;
  const first = $("table").querySelector("tr.on button") ?? $("table").querySelector("td button"); if (first) first.tabIndex = 0;
}

/* ---------- matrix sheet ---------- */
const G = { rows: [], w: 60, h: 24, left: 170, top: 120, hot: null, max: 1 };
const FONT = "Anek, system-ui, sans-serif";
// Canvas text has no tabular figures, so each digit gets its own slot.
let slot = {};
function figures(g, t, right, y) {
  const w = slot[g.font] ??= Math.max(...[..."0123456789"].map(d => g.measureText(d).width));
  for (let i = t.length - 1; i >= 0; i--) {
    const c = t[i], own = g.measureText(c).width, wide = c >= "0" && c <= "9" ? w : own;
    g.fillText(c, right - (wide - own) / 2, y); right -= wide;
  }
}
let thumb = null; // the whole matrix at one pixel a cell
function orderRows() {
  const { n, od } = S;
  G.rows = [...Array(n).keys()];
  if (S.order === "busy") G.rows.sort((a, b) => S.out[b] + S.arr[b] - S.out[a] - S.arr[a]);
  if (S.order === "name") G.rows.sort((a, b) => rank[a] - rank[b]);
  if (S.order === "west") G.rows.sort((a, b) => S.res.points[a][0] - S.res.points[b][0]);
  const sorted = Float32Array.from(od).sort(), peak = Math.max(1, sorted[Math.floor(sorted.length * .998)]), tens = 10 ** Math.floor(Math.log10(peak)); G.max = Math.ceil(peak / tens * 2) / 2 * tens;
  thumb = new OffscreenCanvas(n, n);
  const o = thumb.getContext("2d"), img = o.createImageData(n, n), ramp = Array.from({ length: 256 }, (_, q) => mix(CELL, q / 255));
  G.rows.forEach((i, y) => G.rows.forEach((j, x) => { const c = ramp[Math.min(255, Math.round(Math.sqrt(od[i * n + j] / G.max) * 255))], p = (y * n + x) * 4; img.data[p] = c[0]; img.data[p + 1] = c[1]; img.data[p + 2] = c[2]; img.data[p + 3] = 255; }));
  o.putImageData(img, 0, 0);
}

/* The small matrix beside the map: hover reads a cell, click picks the corridor. */
const M = { left: 17, top: 17, hot: null };
function paintMini() {
  const box = $("mini").parentElement, c = $("mini"), W = box.clientWidth, H = box.clientHeight, dpr = devicePixelRatio || 1, { n, pair } = S;
  if (!W || !H || !thumb || !S.res) return;
  c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); c.style.width = `${W}px`; c.style.height = `${H}px`;
  const g = c.getContext("2d"), w = (W - M.left - 1) / n, h = (H - M.top - 1) / n; M.w = w; M.h = h;
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.fillStyle = "#57636e"; g.font = `11px ${FONT}`; g.textBaseline = "middle";
  const west = S.order === "west";
  g.textAlign = "left"; g.fillText(west ? "Work zones, west" : "Work zones", M.left, 7); if (west) { g.textAlign = "right"; g.fillText("east", W - 1, 7); }
  g.save(); g.translate(7, M.top); g.rotate(-Math.PI / 2); g.textAlign = "right"; g.fillText(west ? "Home zones, west" : "Home zones", 0, 0); g.restore();
  g.imageSmoothingEnabled = Math.min(w, h) * dpr < 3; g.drawImage(thumb, M.left, M.top, n * w, n * h);
  g.strokeStyle = "#a9b3bb"; g.strokeRect(M.left - .5, M.top - .5, n * w + 1, n * h + 1);
  const X = z => M.left + (G.rows.indexOf(z) + .5) * w, Y = z => M.top + (G.rows.indexOf(z) + .5) * h;
  const cross = (i, j, colour) => { g.fillStyle = colour; if (i !== null) g.fillRect(M.left, Y(i) - .5, n * w, 1); if (j !== null) g.fillRect(X(j) - .5, M.top, 1, n * h); };
  if (pair !== null) { const i = Math.floor(pair / n), j = pair % n; cross(i, j, PICK); g.strokeStyle = "#fff"; g.lineWidth = 4; g.strokeRect(X(j) - 4, Y(i) - 4, 8, 8); g.strokeStyle = PICK; g.lineWidth = 2; g.strokeRect(X(j) - 4, Y(i) - 4, 8, 8); }
  else if (S.zone !== null) cross(S.dir === "in" ? null : S.zone, S.dir === "out" ? null : S.zone, PICK);
  if (M.hot) cross(M.hot[0], M.hot[1], "#1d2730"); else if (hovered !== null) cross(hovered, hovered, "#1d2730");
}
let miniQueued = false;
const repaintMini = () => { if (!miniQueued) { miniQueued = true; requestAnimationFrame(() => { miniQueued = false; paintMini(); readMini(); }); } };
function readMini() {
  const k = M.hot ? M.hot[0] * S.n + M.hot[1] : S.pair, i = Math.floor(k / S.n), j = k % S.n;
  $("mini-read").textContent = k === null || !S.res ? "" : `${S.names[i]} to ${S.names[j]}: ${num(S.od[k])}`;
}
const miniCell = e => { const x = Math.floor((e.offsetX - M.left) / M.w), y = Math.floor((e.offsetY - M.top) / M.h); return S.res && x >= 0 && y >= 0 && x < S.n && y < S.n ? [G.rows[y], G.rows[x]] : null; };
$("mini").onpointermove = e => { M.hot = miniCell(e); repaintMini(); };
$("mini").onpointerleave = () => { M.hot = null; repaintMini(); };
$("mini").onclick = e => { const c = miniCell(e); if (c) pickPair(c[0] * S.n + c[1]); };
new ResizeObserver(() => paintMini()).observe($("mini").parentElement);

function drawMatrix() {
  if (S.view !== "matrix" || !S.res) return;
  const { n } = S, box = $("grid"), W = box.clientWidth, H = box.clientHeight, fitted = S.cells === "fit";
  if (fitted) {
    const room = W > 700; G.named = room && Math.min(W - 420, H - 200) / n >= 15;
    G.left = G.named ? 140 : 28; G.top = G.named ? 120 : 28; G.side = room ? 290 : 60;
    G.w = G.h = Math.max(.5, Math.min((W - G.left - G.side) / n, (H - G.top - 64) / n, 44));
  }
  else { G.left = Math.min(170, W * .36); G.top = 130; G.w = 62; G.h = 26; }
  // Past the last cell there is one more row and column for totals.
  const extra = fitted ? 0 : 1;
  $("gsize").style.width = `${G.left + (n + extra) * G.w + (extra ? 20 : 0)}px`; $("gsize").style.height = `${G.top + (n + extra) * G.h}px`;
  paint();
}
function clip(g, t, w) { if (g.measureText(t).width <= w) return t; while (t.length > 1 && g.measureText(t + "…").width > w) t = t.slice(0, -1); return t + "…"; }
function paint() {
  const box = $("grid"), c = $("gc"), W = box.clientWidth, H = box.clientHeight, dpr = devicePixelRatio || 1, { n, od, names, pair } = S, { rows, w, h, left, top, hot } = G;
  if (!W || !H) return;
  if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); c.style.width = `${W}px`; c.style.height = `${H}px`; }
  const g = c.getContext("2d"), sx = box.scrollLeft, sy = box.scrollTop, fitted = S.cells === "fit";
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.fillStyle = "#fff"; g.fillRect(0, 0, W, H); g.textBaseline = "middle";
  const x0 = Math.max(0, Math.floor(sx / w)), x1 = Math.min(n, Math.ceil((sx + W - left) / w)), y0 = Math.max(0, Math.floor(sy / h)), y1 = Math.min(n, Math.ceil((sy + H - top) / h));
  const X = x => left + x * w - sx, Y = y => top + y * h - sy, body = `semi-condensed 12px ${FONT}`, strong = `600 semi-condensed 12px ${FONT}`;
  if (fitted) {
    g.imageSmoothingEnabled = w < 1; g.drawImage(thumb, left, top, n * w, n * w);
    const right = left + n * w, foot = top + n * w, most = Math.max(...S.out, ...S.arr, 1), thick = Math.max(.6, w - (w > 3 ? 1 : 0));
    g.strokeStyle = "#7c8791"; g.strokeRect(left - .5, top - .5, n * w + 1, n * w + 1);
    // Row and column totals as bars along the edges.
    g.fillStyle = css(FLOW[2]);
    rows.forEach((z, q) => { g.fillRect(right + 4, top + q * w, S.out[z] / most * 46, thick); g.fillRect(left + q * w, foot + 4, thick, S.arr[z] / most * 40); });
    g.fillStyle = "#1d2730"; g.font = body;
    if (G.named) rows.forEach((z, q) => {
      g.textAlign = "right"; g.fillText(clip(g, names[z], left - 14), left - 8, top + (q + .5) * w);
      g.save(); g.translate(left + (q + .5) * w, top - 8); g.rotate(-Math.PI / 2); g.textAlign = "left"; g.fillText(clip(g, names[z], top - 12), 0, 0); g.restore();
    });
    else {
      g.textAlign = "left"; g.fillText("Work zones", left, 14);
      g.save(); g.translate(14, top); g.rotate(-Math.PI / 2); g.textAlign = "right"; g.fillText("Home zones", 0, 0); g.restore();
    }
    if (hot) { g.fillStyle = PICK; const cx = left + (hot[1] + .5) * w, cy = top + (hot[0] + .5) * w; g.fillRect(left, cy, n * w + 54, 1); g.fillRect(cx, top, 1, n * w + 46); }
    if (G.side > 200) {
      const kx = right + 80; g.textAlign = "left"; g.fillStyle = "#1d2730"; g.font = strong; g.fillText("Commuters a day", kx, top + 8);
      const ramp = g.createLinearGradient(kx, 0, kx + 170, 0); for (let q = 0; q <= 8; q++) ramp.addColorStop(q / 8, css(mix(CELL, q / 8)));
      g.fillStyle = ramp; g.fillRect(kx, top + 22, 170, 12); g.strokeStyle = "#b9c2c9"; g.strokeRect(kx + .5, top + 22.5, 170, 12);
      g.fillStyle = "#57636e"; g.font = body; g.fillText("0", kx, top + 48); g.fillText(num(G.max / 4), kx + 85 - g.measureText(num(G.max / 4)).width / 2, top + 48); g.textAlign = "right"; g.fillText(`${num(G.max)}+`, kx + 170, top + 48);
      g.textAlign = "left"; ["Bars on the right: commuters", "living in each home zone.", "Bars below: commuters", "working in each work zone."].forEach((t, q) => g.fillText(t, kx, top + 80 + q * 18));
    }
  } else {
    g.save(); g.beginPath(); g.rect(left, top, W - left, H - top); g.clip(); g.textAlign = "right"; g.font = body;
    const cut = S.lo > 0 || S.hi < S.max;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const k = rows[y] * n + rows[x], v = od[k], away = cut && (S.km[k] < S.lo || S.km[k] > S.hi), t = away ? 0 : Math.min(1, Math.sqrt(v / G.max));
      g.fillStyle = css(mix(SHEET, t)); g.fillRect(X(x), Y(y), w - 1, h - 1);
      g.fillStyle = v < .5 || away ? "#6b757e" : "#1d2730"; figures(g, num(v), X(x) + w - 8, Y(y) + h / 2);
      if (hot && hot[0] === y && hot[1] === x) { g.strokeStyle = "#1d2730"; g.strokeRect(X(x) + .5, Y(y) + .5, w - 2, h - 2); }
    }
    g.font = strong; g.fillStyle = "#1d2730";
    for (let y = y0; y < y1; y++) figures(g, num(S.out[rows[y]]), X(n) + w + 8, Y(y) + h / 2);
    for (let x = x0; x < x1; x++) figures(g, num(S.arr[rows[x]]), X(x) + w - 6, Y(n) + h / 2);
    g.restore();
    g.fillStyle = "#f3f5f7"; g.fillRect(0, 0, W, top); g.fillRect(0, 0, left, H);
    if (hot) { g.fillStyle = "#cfe0f5"; g.fillRect(0, Math.max(top, Y(hot[0])), left, h - 1); g.fillRect(Math.max(left, X(hot[1])), 0, w - 1, top); }
    g.save(); g.beginPath(); g.rect(0, top, left, H - top); g.clip(); g.textAlign = "left";
    for (let y = y0; y <= Math.min(n, y1); y++) { g.font = y === n ? strong : body; g.fillStyle = "#1d2730"; g.fillText(y === n ? "Total jobs filled" : clip(g, names[rows[y]], left - 24), 16, Y(y) + h / 2); }
    g.restore();
    g.save(); g.beginPath(); g.rect(left, 0, W - left, top); g.clip(); g.textAlign = "left";
    for (let x = x0; x <= Math.min(n, x1); x++) { g.save(); g.translate(X(x) + w / 2, top - 8); g.rotate(-Math.PI / 2); g.font = x === n ? strong : body; g.fillStyle = "#1d2730"; g.fillText(x === n ? "Total workers" : clip(g, names[rows[x]], top - 16), 0, 0); g.restore(); }
    g.restore();
    g.fillStyle = "#f3f5f7"; g.fillRect(0, 0, left, top); g.fillStyle = "#57636e"; g.font = body; g.textAlign = "left";
    g.fillText("Home zones in rows", 16, top - 34); g.fillText("Work zones in columns", 16, top - 16);
    g.fillStyle = "#87929c"; g.fillRect(left - 1, 0, 1, H); g.fillRect(0, top - 1, W, 1);
  }
  if (pair !== null) {
    const y = rows.indexOf(Math.floor(pair / n)), x = rows.indexOf(pair % n), pad = Math.max(0, (8 - w) / 2);
    g.save(); g.beginPath(); g.rect(left - 4, top - 4, W, H); g.clip(); g.strokeStyle = PICK; g.lineWidth = 2; g.strokeRect(X(x) - pad, Y(y) - pad, w - 1 + pad * 2, h - 1 + pad * 2); g.restore();
  }
}
function cellAt(e) {
  const r = $("grid").getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  if (x < G.left || y < G.top) return null;
  const col = Math.floor((x - G.left + $("grid").scrollLeft) / G.w), row = Math.floor((y - G.top + $("grid").scrollTop) / G.h);
  return row < S.n && col < S.n ? [row, col] : null;
}
function readCell(k = S.pair) {
  if (k === null) { $("cell").textContent = "Click a cell to select that corridor"; return; }
  const i = Math.floor(k / S.n), j = k % S.n;
  $("cell").innerHTML = i === j ? `<b>${num(S.od[k])}</b> trips inside ${esc(S.names[i])}` : `<b>${num(S.od[k])}</b> from ${esc(S.names[i])} to ${esc(S.names[j])}, ${S.km[k].toFixed(1)} km`;
}
let queued = false;
const repaint = () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; paint(); }); } };
$("grid").onscroll = repaint;
$("grid").onpointermove = e => { const c = cellAt(e); if (String(c) === String(G.hot)) return; G.hot = c; readCell(c ? G.rows[c[0]] * S.n + G.rows[c[1]] : undefined); repaint(); };
$("grid").onpointerleave = () => { G.hot = null; readCell(); repaint(); };
$("grid").onclick = e => { const c = cellAt(e); if (c) pickPair(G.rows[c[0]] * S.n + G.rows[c[1]]); };
$("grid").onkeydown = e => {
  const step = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0], Home: [0, -S.n], End: [0, S.n] }[e.key], n = S.n;
  if (!step && e.key !== "Enter") return;
  e.preventDefault();
  if (!G.hot) G.hot = S.pair !== null ? [G.rows.indexOf(Math.floor(S.pair / n)), G.rows.indexOf(S.pair % n)] : [0, 0];
  else if (step) G.hot = G.hot.map((v, q) => Math.max(0, Math.min(n - 1, v + step[q])));
  const k = G.rows[G.hot[0]] * n + G.rows[G.hot[1]], box = $("grid");
  if (!step) { pickPair(k); return; }
  if (S.cells === "numbers") {
    const x = G.hot[1] * G.w, y = G.hot[0] * G.h;
    box.scrollLeft = Math.min(x, Math.max(box.scrollLeft, x + G.w - box.clientWidth + G.left)); box.scrollTop = Math.min(y, Math.max(box.scrollTop, y + G.h - box.clientHeight + G.top));
  }
  readCell(k); repaint();
};
$("tomap").onclick = () => { setView("map"); if (S.pair !== null) frame(S.pair); $("t-matrix").focus({ focusVisible: false }); };
$("full").onclick = () => { setView("matrix"); $("grid").focus({ focusVisible: false }); };
$("order").onchange = e => { S.order = e.target.value; orderRows(); drawMatrix(); repaintMini(); };
document.querySelectorAll("[name=cells]").forEach(r => r.onchange = () => { S.cells = r.value; $("grid").scrollTo(0, 0); drawMatrix(); });
new ResizeObserver(drawMatrix).observe($("grid"));
function setView(v) {
  S.view = v; $("sheet").hidden = v !== "matrix"; document.body.classList.toggle("matrix", v === "matrix"); if (v === "matrix" && (narrow.matches || S.panel === "matrix")) openPanel(null);
  for (const e of [".stage", "#legend", "#inspect", ".tools"]) document.querySelector(e).inert = v === "matrix";
  if (S.res) { drawMatrix(); readCell(); }
}

/* ---------- selection ---------- */

function mark() {
  const { pair, n } = S, want = pair !== null ? [Math.floor(pair / n), pair % n] : S.zone !== null ? [S.zone] : [];
  marked.forEach(z => { if (!want.includes(z)) map.setFeatureState({ source: "zones", id: z }, { sel: false }); });
  want.forEach(z => map.setFeatureState({ source: "zones", id: z }, { sel: true })); marked = want;
  ends.forEach(m => m.remove()); ends = [];
  if (pair === null) return;
  const [i, j] = want, pts = S.res.points, up = pts[i][1] >= pts[j][1];
  const flag = (z, text, above) => { const el = document.createElement("div"); el.className = "end"; el.textContent = text; ends.push(new maplibregl.Marker({ element: el, anchor: above ? "bottom" : "top", offset: [0, above ? -8 : 8] }).setLngLat(pts[z]).addTo(map)); };
  if (i === j) flag(i, S.names[i], true); else { flag(i, `Home: ${S.names[i]}`, up); flag(j, `Work: ${S.names[j]}`, !up); }
}
function render(redraw = false) { orderRows(); repaintMini(); drawSummary(); drawInputs(); drawProfile(); if (!redraw) shadeZones(); drawFlows(redraw); drawInspect(); drawTable(); drawMatrix(); readCell(); }

function pickZone(z) {
  S.zone = S.zone === z ? null : z; S.pair = null; mark();
  if (S.zone !== null && S.table === "corridors") $("table").scrollTop = 0;
  drawProfile(); drawFlows(true); drawInspect(); drawTable(); repaintMini();
  if (narrow.matches) { if (S.zone !== null) openPanel(null); if (!moved) fit(); }
}
function pickPair(k) {
  if (S.pair !== k) setMode("lines"); // a single corridor only shows as a line
  S.pair = S.pair === k ? null : k; mark(); drawFlows(false); drawInspect(); repaint(); repaintMini(); readCell();
  document.querySelectorAll("tr[data-pair]").forEach(r => { const on = +r.dataset.pair === S.pair; r.classList.toggle("on", on); r.querySelector("button").setAttribute("aria-pressed", on); });
  if (S.pair !== null && S.view === "map") { if (narrow.matches) openPanel(null); frame(k); }
}
function frame(k) {
  const a = S.res.points[Math.floor(k / S.n)], b = S.res.points[k % S.n], p = map.project(a), q = map.project(b), room = clear(), { clientWidth: W, clientHeight: H } = map.getContainer();
  const seen = c => c.x > room.left && c.x < W - room.right && c.y > room.top && c.y < H - room.bottom;
  if (seen(p) && seen(q) && Math.hypot(p.x - q.x, p.y - q.y) > 90) return;
  for (const side in room) room[side] += !narrow.matches ? 90 : side === "left" || side === "right" ? 60 : 30; // room for the Home and Work labels
  map.fitBounds(new maplibregl.LngLatBounds(a, a).extend(b), { padding: room, maxZoom: 13, pitch: map.getPitch(), bearing: map.getBearing(), duration: calm() ? 0 : 700 });
}
/* ---------- loading zones ---------- */
// A zone set is a layer the user can come back to: the city's own zones, an uploaded file, or drawn zones.
async function setZones(set) {
  await ready;
  const keep = ["city", "participation", "set", "zones", "names", "label", "jobs", "area"], before = Object.fromEntries(keep.map(k => [k, S[k]]));
  if (S.city?.id !== set.city) { S.city = S.cities.find(c => c.id === set.city); S.participation = S.city.participation; }
  S.zones = { type: "FeatureCollection", features: set.fc.features.map((f, i) => ({ type: "Feature", id: i, properties: { name: f.properties?.name ?? `Zone ${i + 1}` }, geometry: f.geometry })) };
  S.set = set; S.names = S.zones.features.map(f => String(f.properties.name)); S.label = set.label; S.jobs = set.jobs ??= {}; S.area = S.zones.features.map(f => areaOf(f.geometry));
  $("city").value = S.city.id;
  if (!S.sets.includes(set)) S.sets.push(set);
  if (!await estimate({ fresh: true })) {
    if (S.set === set) { if (before.zones) Object.assign(S, before); if (set.temp) S.sets = S.sets.filter(s => s !== set); $("city").value = S.city.id; }
    return false;
  }
  set.temp = false;
  map.removeFeatureState({ source: "zones" }); marked = []; mark();
  map.getSource("zones").setData(S.zones); shadeZones(); drawTable(); drawLegend(); fit();
  return true;
}
async function setCity(id) {
  const c = S.cities.find(x => x.id === id), done = busy(`Loading ${c.name}`);
  try {
    const own = S.sets.find(s => s.own && s.city === id) ?? { own: true, city: id, label: ownLabel(c), fc: await api(`api/cities/${id}/zones`) };
    await setZones(own);
  } catch (e) { fail(e.message); if (S.city) $("city").value = S.city.id; } finally { done(); }
}
async function upload(file) {
  if (!file) return;
  const done = busy(`Reading ${file.name}`), body = new FormData(); body.append("file", file);
  try {
    const r = await api("api/zones", { method: "POST", body });
    if (!r.city || builder.open) { builder.start({ fc: r.zones, numbers: r.numbers, name: file.name.replace(/\.\w+$/, ""), km2: r.zones.features.reduce((a, f) => a + areaOf(f.geometry), 0) }); return; }
    await setZones({ temp: true, city: r.city, label: file.name, fc: r.zones, fields: r.fields, field: r.field, numbers: r.numbers });
  } catch (e) { fail(e.message); } finally { done(); $("file").value = ""; }
}

/* ---------- drawing ---------- */
// Drawn zones stay in this browser, so closing the tool or the page does not lose them.
let draw = null, drawn = [];
try { S.sketch = JSON.parse(localStorage.getItem("drawn-zones")) ?? {}; } catch { /* storage is off */ }
const shapeOf = id => draw.getSnapshot().find(f => f.id === id)?.geometry;
function keepSketch() {
  S.sketch[S.city.id] = drawn.map(d => ({ name: d.name.trim() || "Zone", geometry: shapeOf(d.id) })).filter(d => d.geometry);
  try { localStorage.setItem("drawn-zones", JSON.stringify(S.sketch)); } catch { /* storage is off */ }
}
function drawState() {
  const n = drawn.length, edit = document.querySelector("[name=pen]:checked").value === "select";
  $("draw-done").disabled = n < 2;
  $("drawhint").textContent = edit ? "Click a zone, then drag its corners. Drag a midpoint to add one." : n === 1 ? "Draw at least one more zone. Corners snap to the last one." : "Click to place corners. Click the first corner to finish, Escape to start again.";
  $("drawlist").innerHTML = `<h2>${n ? `Your zones (${n})` : "Your zones"}</h2>${n ? `<ul>${drawn.map((d, i) => `<li><input type="text" data-name="${i}" value="${esc(d.name)}" maxlength="80" aria-label="Name of zone ${i + 1}"><span class="muted">${areaOf(shapeOf(d.id)).toFixed(1)} km²</span><button class="icon" data-remove="${i}" aria-label="Remove ${esc(d.name)}" title="Remove"><svg><use href="#i-close"/></svg></button></li>`).join("")}</ul>` : ""}
    <p class="muted">${n ? "" : "Each zone you finish appears here with its area, ready to name. "}The model works in ${S.city.kind === "zones" ? `zones of about ${S.city.cell_km2} km²` : `${S.city.cell_km2} km² cells`}, so zones larger than that give steadier results.</p>`;
}
function setPen(v) { document.querySelector(`[name=pen][value=${v}]`).checked = true; draw.setMode(v); drawState(); }
function startDraw() {
  if (draw || !S.city) return;
  setView("map"); drawn = [];
  if (S.pair !== null) pickPair(S.pair);
  const look = { fillColor: PICK, fillOpacity: .14, outlineColor: PICK, outlineWidth: 2, closingPointColor: "#ffffff", closingPointOutlineColor: PICK, closingPointWidth: 6 };
  draw = new TerraDraw({
    adapter: new TerraDrawMapLibreGLAdapter({ map, lib: maplibregl }),
    modes: [new TerraDrawPolygonMode({ snapping: { toCoordinate: true }, styles: look }), new TerraDrawSelectMode({
      flags: { polygon: { feature: { draggable: true, coordinates: { midpoints: true, draggable: true, deletable: true } } } },
      styles: { selectedPolygonColor: PICK, selectedPolygonFillOpacity: .2, selectedPolygonOutlineColor: PICK, selectedPolygonOutlineWidth: 2, selectionPointColor: "#ffffff", selectionPointOutlineColor: PICK, selectionPointOutlineWidth: 2, midPointColor: PICK },
    })],
  });
  draw.start();
  const saved = S.sketch[S.city.id] ?? [];
  if (saved.length) draw.addFeatures(saved.map(d => ({ type: "Feature", properties: { mode: "polygon" }, geometry: d.geometry }))).forEach((r, i) => { if (r.valid) drawn.push({ id: r.id, name: saved[i].name }); });
  draw.on("finish", (id, what) => {
    if (what?.action === "draw" || !what) { let k = drawn.length + 1; while (drawn.some(d => d.name === `Zone ${k}`)) k++; drawn.push({ id, name: `Zone ${k}` }); }
    keepSketch(); drawState();
  });
  layers();
  map.easeTo({ pitch: 0, bearing: 0, duration: 300 });
  $("drawbar").hidden = $("drawlist").hidden = false; $("legend").hidden = $("motion").hidden = true;
  for (const id of ["draw", "upload", "export", "zoneset"]) $(id).disabled = true;
  document.body.classList.add("drawing"); hideTip(); setPen("polygon");
}
function endDraw() {
  if (!draw) return;
  keepSketch(); draw.stop(); draw = null;
  layers();
  $("drawbar").hidden = $("drawlist").hidden = true; $("motion").hidden = false; $("legend").hidden = !S.res;
  for (const id of ["draw", "upload", "export", "zoneset"]) $(id).disabled = false;
  document.body.classList.remove("drawing"); $("draw").focus({ focusVisible: false });
  if (flows.liftTo) map.easeTo({ pitch: 50, duration: 400 });
}
$("draw").onclick = startDraw;
$("draw-cancel").onclick = endDraw;
document.querySelectorAll("[name=pen]").forEach(r => r.onchange = () => setPen(r.value));
$("drawlist").addEventListener("input", e => { const i = e.target.dataset.name; if (i !== undefined) { drawn[i].name = e.target.value; keepSketch(); } });
$("drawlist").addEventListener("click", e => {
  const b = e.target.closest("[data-remove]"); if (!b) return;
  const pen = document.querySelector("[name=pen]:checked").value;
  draw.setMode("polygon"); draw.removeFeatures([drawn.splice(+b.dataset.remove, 1)[0].id]); keepSketch(); setPen(pen);
});
$("draw-done").onclick = () => {
  endDraw();
  const city = S.city.id; S.sets = S.sets.filter(s => !s.drawn || s.city !== city);
  setZones({ drawn: true, city, label: "Drawn zones", fc: { features: S.sketch[city].map(d => ({ properties: { name: d.name }, geometry: d.geometry })) } });
};

/* ---------- pointer ---------- */
const tip = $("tip");
function showTip(x, y, title, text) {
  tip.innerHTML = `<b>${esc(title)}</b><span>${esc(text)}</span>`; tip.hidden = false;
  const w = tip.offsetWidth, h = tip.offsetHeight, box = tip.parentElement;
  tip.style.transform = `translate(${Math.max(8, Math.min(x + 14, box.clientWidth - w - 8))}px,${y - h - 12 < 8 ? y + 18 : y - h - 12}px)`;
}
function hideTip() {
  tip.hidden = true;
  if (hovered !== null && !slow) map.setFeatureState({ source: "zones", id: hovered }, { hover: false });
  if (hovered !== null) repaintMini();
  hovered = null; map.getCanvas().style.cursor = "";
}
for (const layer of ["zone-fill", "zone-tower"]) {
map.on("mousemove", layer, e => {
  if (draw || !S.res) return;
  const z = e.features[0].id;
  if (z !== hovered) { hideTip(); hovered = z; repaintMini(); if (!slow) map.setFeatureState({ source: "zones", id: z }, { hover: true }); /* an outline would redraw the whole map */ map.getCanvas().style.cursor = "pointer"; }
  if (S.mode !== "lines") {
    const { of, verb } = TRIPS[S.mode], v = of(z); showTip(e.point.x, e.point.y, S.names[z], `${num(v)} trips to work ${verb}, ${num(v / Math.max(S.area[z], .01))} per km²`); return;
  }
  const from = S.zone !== null && S.zone !== z && S.dir !== "both";
  const v = from ? S.dir === "out" ? S.od[S.zone * S.n + z] : S.od[z * S.n + S.zone] : 0;
  showTip(e.point.x, e.point.y, S.names[z], from ? `${num(v)} commuters ${S.dir === "out" ? "from" : "to"} ${S.names[S.zone]}` : `${num(S.out[z] + S.res.to_rest[z])} workers live here, ${num(jobsIn(z))} work here`);
});
map.on("mouseleave", layer, hideTip);
map.on("click", layer, e => { if (!draw && S.res) pickZone(e.features[0].id); });
}

/* ---------- controls ---------- */
function inputError(id, text = "") { $(`${id}-err`).textContent = text; $(`${id}-err`).hidden = !text; $(id).setAttribute("aria-invalid", !!text); }
const TOP_MIN = 10, TOP_MAX = 3000;
const toTop = v => Math.round(TOP_MIN * (TOP_MAX / TOP_MIN) ** (v / 100));
const fromTop = v => Math.log(v / TOP_MIN) / Math.log(TOP_MAX / TOP_MIN) * 100;
$("top").value = fromTop(S.top);
$("top").oninput = e => { S.top = toTop(+e.target.value); drawFlows(false); };
$("kmin").oninput = e => { S.lo = Math.min(+e.target.value, S.hi - 1); drawProfile(); drawFlows(false); drawTable(); repaint(); };
$("kmax").oninput = e => { S.hi = Math.max(+e.target.value, S.lo + 1); drawProfile(); drawFlows(false); drawTable(); repaint(); };
$("shade").onchange = e => { S.shade = e.target.value; if (S.res) { shadeZones(); drawLegend(); } };
for (const [id, key] of [["part", "participation"]]) $(id).onchange = async e => {
  const t = e.target, v = Number(t.value), before = S[key];
  if (t.value === "" || !(v >= +t.min && v <= +t.max)) { inputError(id, `Enter a share between ${t.min}% and ${t.max}%.`); return; }
  inputError(id);
  S[key] = v / 100; if (!await estimate()) { S[key] = before; drawInputs(); }
};
$("reset-inputs").onclick = () => { S.participation = S.city.participation; estimate(); };
const rename = (b, text) => { b.dataset.tip = text; b.setAttribute("aria-label", text); };
function setPlaying(on) {
  flows.play(on); rename($("play"), on ? "Pause movement" : "Play movement");
  $("play").querySelector("use").setAttribute("href", on ? "#i-pause" : "#i-play");
}
setPlaying(flows.playing);
$("play").onclick = () => setPlaying(!flows.playing);
$("tilt").onclick = () => {
  const on = !flows.liftTo; flows.liftTo = on ? 1 : 0; $("tilt").setAttribute("aria-pressed", on); nameTilt(); layers(); rise(); if (S.res) drawLegend();
  map.easeTo({ pitch: on ? 50 : 0, bearing: on ? -14 : 0, duration: calm() ? 0 : 900 });
};
$("north").onclick = () => map.easeTo({ bearing: 0, duration: calm() ? 0 : 400 });
$("fit").onclick = () => fit();
$("zin").onclick = () => map.zoomIn({ duration: calm() ? 0 : 300 }); $("zout").onclick = () => map.zoomOut({ duration: calm() ? 0 : 300 });
$("alert").querySelector("button").onclick = () => { $("alert").hidden = true; };
$("city").onchange = e => { endDraw(); builder.close(false); setCity(e.target.value); };
$("choose").onclick = () => { $("uploads").hidePopover(); $("file").click(); };
$("file").onchange = e => upload(e.target.files[0]);
let drag = 0;
const hasFile = e => e.dataTransfer?.types.includes("Files");
addEventListener("dragenter", e => { if (hasFile(e)) { drag++; $("drop").hidden = false; } });
addEventListener("dragleave", e => { if (hasFile(e) && --drag <= 0) { drag = 0; $("drop").hidden = true; } });
addEventListener("dragover", e => { if (hasFile(e)) e.preventDefault(); });
addEventListener("drop", e => { if (!hasFile(e)) return; e.preventDefault(); drag = 0; $("drop").hidden = true; endDraw(); upload(e.dataTransfer.files[0]); });

// One panel at a time. The same button opens and closes it.
const PANELS = { corridors: "Corridors", zones: "Zones", matrix: "OD matrix", summary: "Totals", inputs: "Assumptions" };
function openPanel(kind, focus) {
  if (!focus && $("panel").contains(document.activeElement) && kind !== S.panel) $(`t-${kind ?? S.panel}`).focus({ focusVisible: false });
  S.panel = kind;
  for (const k in PANELS) $(`t-${k}`).setAttribute("aria-expanded", k === kind);
  $("panel").hidden = !kind; if (!kind) return;
  if (narrow.matches && S.view === "matrix") setView("map");
  const table = kind in COLUMNS; if (table) S.table = kind;
  $("panel").dataset.kind = kind; $("panel-title").textContent = PANELS[kind];
  $("table").hidden = $("find").parentElement.hidden = !table; $("p-matrix").hidden = $("full").hidden = kind !== "matrix"; $("mini-read").textContent = "";
  $("p-summary").hidden = kind !== "summary"; $("p-inputs").hidden = kind !== "inputs";
  if (table) { $("table").scrollTop = 0; if (S.res) drawTable(); } else if (kind === "matrix") { if (S.view === "matrix") setView("map"); repaintMini(); }
}
for (const k in PANELS) $(`t-${k}`).onclick = () => { openPanel(S.panel === k ? null : k); if (!moved && !narrow.matches && S.res) fit(); };
$("p-close").onclick = () => { const k = S.panel; openPanel(null); $(`t-${k}`).focus({ focusVisible: false }); if (!moved && !narrow.matches) fit(); };
$("status").onclick = e => { if (e.target.closest("[data-act=limits]")) openPanel("inputs"); };
const orient = () => { $("layers").open = innerWidth >= 1200 && innerHeight >= 700; };
narrow.onchange = orient; orient();
openPanel(innerWidth >= 960 ? "corridors" : null);

$("find").oninput = e => { S.find = e.target.value; if (S.res) drawTable(); };
$("table").onclick = e => {
  const sort = e.target.closest("[data-sort]")?.dataset.sort, row = e.target.closest("tr[data-pair],tr[data-zone]");
  if (sort) {
    const now = S.sort[S.table], first = COLUMNS[S.table].find(c => c[0] === sort)[3];
    S.sort[S.table] = [sort, now[0] === sort ? -now[1] : first]; drawTable(); $("table").querySelector(`[data-sort=${sort}]`).focus();
  } else if (row?.dataset.pair) pickPair(+row.dataset.pair);
  else if (row) { pickZone(+row.dataset.zone); $("table").querySelector(`tr[data-zone="${row.dataset.zone}"] button`)?.focus({ preventScroll: true }); }
};
$("table").onkeydown = e => {
  const row = e.target.closest("tbody tr"), next = e.key === "ArrowDown" ? row?.nextElementSibling : e.key === "ArrowUp" ? row?.previousElementSibling : null;
  if (!next) return;
  e.preventDefault(); e.target.tabIndex = -1; const b = next.querySelector("button"); b.tabIndex = 0; b.focus();
};
$("inspect").addEventListener("change", e => { if (e.target.name === "dir") { S.dir = e.target.value; drawProfile(); drawFlows(true); drawTable(); repaintMini(); } });
$("inspect").addEventListener("submit", async e => {
  e.preventDefault();
  const v = Number($("jobs").value.replace(/[,\s]/g, "")), before = { ...S.jobs };
  if (!Number.isFinite(v) || v < 0 || !$("jobs").value.trim()) { inputError("jobs", "Enter the number of jobs as a whole number."); return; }
  S.jobs[S.zone] = Math.round(v);
  if (!await estimate()) S.jobs = before;
});
document.querySelector("main").addEventListener("click", e => {
  const act = e.target.closest("[data-act]")?.dataset.act, job = e.target.closest("[data-reset-job]");
  if (act === "clear-zone") pickZone(S.zone);
  if (act === "clear-pair") pickPair(S.pair);
  if (act?.startsWith("clear")) $(`t-${S.panel ?? S.table}`).focus({ focusVisible: false });
  if (act === "all-km") { S.lo = 0; S.hi = S.max; drawProfile(); drawFlows(false); drawTable(); repaint(); }
  if (job) { delete S.jobs[job.dataset.resetJob]; estimate(); }
});
addEventListener("keydown", e => { if (e.key === "/" && !draw && S.view === "map" && !e.target.closest("input,select")) { e.preventDefault(); if (!(S.panel in COLUMNS)) openPanel(S.table); $("find").focus(); }
  if (e.key === "Escape" && builder.open) { builder.close(); return; } if (e.key === "Escape" && !draw && !document.querySelector(":popover-open") && S.res) { if (S.pair !== null) pickPair(S.pair); else if (S.zone !== null) pickZone(S.zone); } });
/* ---------- export ---------- */
function save(blob, name) {
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `${S.city.id}-${name}`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
// Names come from uploaded files: quote them, and stop spreadsheets reading them as formulas.
const cell = v => typeof v === "number" ? v : `"${String(v).replace(/^([=+\-@\t])/, "'$1").replace(/"/g, '""')}"`;
const csv = rows => new Blob(["\ufeff", rows.map(r => r.map(cell).join(",")).join("\r\n")], { type: "text/csv" });
const r2 = x => Math.round(x * 100) / 100;
const today = () => new Date().toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" });
// A map that can go straight into a report: title, legend, source and limits on the picture itself.
function report() {
  const m = map.getCanvas(), k = m.width / m.clientWidth, W = m.clientWidth, H = m.clientHeight, c = document.createElement("canvas"), g = c.getContext("2d");
  const wrap = (t, w) => { const out = [""]; for (const word of t.split(" ")) { const next = `${out.at(-1)} ${word}`.trim(); if (g.measureText(next).width > w) out.push(word); else out[out.length - 1] = next; } return out; };
  const small = `12px ${FONT}`; g.font = small;
  const foot = wrap(`Modelled with GlODGen from satellite images and population, not surveyed. Assumes ${pct(S.participation)} of residents work.${S.mode !== "lines" ? ` ${TRIPS[S.mode].where}` : S.shade ? ` Darker zones have more ${S.shade === "jobs" ? "jobs" : "resident workers"} per km², up to ${num(shadeMax)} or more.` : ""} Colour classes: ${METHODS[S.method].toLowerCase().replace("jenks", "Jenks")}. Base map: OpenFreeMap, OpenMapTiles, OpenStreetMap contributors. ${today()}.`, W - 40);
  const head = 72, tail = 20 + foot.length * 18;
  c.width = W * k; c.height = (H + head + tail) * k; g.scale(k, k);
  g.fillStyle = "#fff"; g.fillRect(0, 0, W, H + head + tail); g.drawImage(m, 0, head, W, H);
  g.fillStyle = "#1d2730"; g.textBaseline = "alphabetic"; g.font = `600 22px ${FONT}`; g.fillText(`Where commuters travel in ${S.city.name}`, 20, 32);
  g.font = `15px ${FONT}`; g.fillStyle = "#57636e";
  const p = S.pair, sel = S.mode !== "lines" ? `${TRIPS[S.mode].name}: commuters a day${S.per === "km" ? " per km²" : " in each zone"}${flows.liftTo ? ", taller is more" : ""}` : p === null ? `${$("top-out").textContent}, ${$("top-share").textContent}` : `${S.names[Math.floor(p / S.n)]} to ${S.names[p % S.n]}: ${num(S.od[p])} commuters a day`;
  g.fillText(`${S.label}, ${zoneCount(S.n)}. ${sel}`, 20, 55);
  const rows = S.mode === "lines" ? legendRows : heatRows, size = rows.map(() => 18), h = 50 + size.reduce((a, b) => a + b, 0); let y = head + H - h - 8;
  g.fillStyle = "#fff"; g.fillRect(8, y, 168, h); g.strokeStyle = "#7c8791"; g.strokeRect(8.5, y + .5, 167, h - 1);
  g.fillStyle = "#1d2730"; g.font = `600 13px ${FONT}`; g.fillText(S.mode !== "lines" && S.per === "km" ? "Commuters a day per km²" : "Commuters a day", 18, y + 19); y += 25;
  g.textBaseline = "middle"; g.font = `13px ${FONT}`;
  rows.forEach((r, i) => { const q = y + size[i] / 2, w = r.w; if (S.mode !== "lines") { g.fillStyle = r.colour; g.fillRect(18, q - 6, 34, 12); g.fillStyle = "#1d2730"; g.fillText(r.text, 62, q + 1); y += size[i]; return; } const fade = g.createLinearGradient(18, 0, 52, 0); fade.addColorStop(0, "#fff"); fade.addColorStop(.85, r.colour); g.fillStyle = fade; g.beginPath(); g.moveTo(18, q - w * .23); g.lineTo(52, q - w / 2); g.lineTo(52, q + w / 2); g.lineTo(18, q + w * .23); g.fill(); g.fillStyle = "#1d2730"; g.fillText(r.text, 62, q + 1); y += size[i]; });
  g.fillStyle = "#57636e"; g.font = small; g.fillText(S.mode === "lines" ? "Faint end home, solid end work" : TRIPS[S.mode].name, 18, y + 11);
  g.textBaseline = "alphabetic"; foot.forEach((t, i) => g.fillText(t, 20, head + H + 24 + i * 18));
  return c;
}
const exporters = {
  matrix() { const { n } = S; save(csv([["home \\ work", ...S.names], ...S.names.map((m, i) => [m, ...Array.from({ length: n }, (_, j) => r2(S.od[i * n + j]))])]), "od-matrix-modelled.csv"); },
  pairs() {
    const { n } = S, rows = [["home_zone", "work_zone", "commuters_modelled", "straight_line_km"]];
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (S.od[i * n + j] > 0) rows.push([S.names[i], S.names[j], r2(S.od[i * n + j]), i === j ? 0 : r2(S.km[i * n + j])]);
    save(csv(rows), "od-list-modelled.csv");
  },
  totals() {
    save(csv([["zone", "area_km2", "production_modelled", "attraction_modelled", "production_per_km2", "attraction_per_km2", "trips_inside_zone"], ...S.names.map((m, z) => { const p = workers(z), a = jobsIn(z), k = Math.max(S.area[z], .01); return [m, r2(S.area[z]), Math.round(p), Math.round(a), Math.round(p / k), Math.round(a / k), Math.round(S.od[z * S.n + z])]; })]), "production-attraction-modelled.csv");
  },
  lines() {
    const { n } = S;
    save(new Blob([JSON.stringify({ type: "FeatureCollection", features: S.shown.map(k => ({ type: "Feature", properties: { home: S.names[Math.floor(k / n)], work: S.names[k % n], commuters_modelled: r2(S.od[k]), km: r2(S.km[k]) }, geometry: { type: "LineString", coordinates: [S.res.points[Math.floor(k / n)], S.res.points[k % n]] } })) })], { type: "application/geo+json" }), "desire-lines-modelled.geojson");
  },
  zones() {
    save(new Blob([JSON.stringify({ type: "FeatureCollection", features: S.zones.features.map((f, z) => ({ type: "Feature", geometry: f.geometry, properties: { name: S.names[z], population: S.res.population[z], workers_modelled: Math.round(S.out[z] + S.res.to_rest[z]), jobs_modelled: Math.round(jobsIn(z)), jobs_set_by_user: z in S.jobs, trips_inside_zone: Math.round(S.od[z * S.n + z]) } })) })], { type: "application/geo+json" }), "zones-modelled.geojson");
  },
  image() { map.once("render", () => { const c = report(); c.toBlob(b => save(b, `${{ lines: "desire-lines", prod: "production", attr: "attraction" }[S.mode]}-modelled.png`)); }); map.triggerRepaint(); },
  notes() { save(new Blob([[`Commuting estimate for ${S.city.name}: ${S.label}, ${zoneCount(S.n)}`, today(), "", `Commuters a day within these zones: ${num(S.res.total)}`, `Residents who work: ${pct(S.participation)} (${pct(S.city.participation)} in ${S.city.participation_source})`, ...Object.entries(S.jobs).map(([z, v]) => `Job count set by the user for ${S.names[z]}: ${num(v)}`), "", ...[...$("about").querySelectorAll("li")].map(l => `- ${l.textContent.trim()}`), "- Distances are straight lines between zone centres.", "- Base map: OpenFreeMap, OpenMapTiles, OpenStreetMap contributors."].join("\r\n")], { type: "text/plain" }), "notes.txt"); },
};
$("exports").onclick = e => { const b = e.target.closest("[data-export]"); if (b) { exporters[b.dataset.export](); $("exports").hidePopover(); } };

/* ---------- adding a city ---------- */
function drawCities() { $("city").innerHTML = S.cities.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join(""); if (S.city) $("city").value = S.city.id; }
builder = addCity({
  $, esc, num, api, map, ready, fail, bounds, choose: () => $("file").click(),
  onopen: setCity, ondone: async () => { S.cities = await api("api/cities"); drawCities(); },
  onclose(closed, refit) {
    if (!closed) { endDraw(); setView("map"); hideTip(); }
    document.body.classList.toggle("building", !closed); layers(); mark();
    if (closed) { ends.forEach(m => m.getElement().hidden = false); if (refit) fit(); } else ends.forEach(m => m.getElement().hidden = true);
  },
});

/* ---------- start ---------- */
try {
  S.cities = await api("api/cities");
  await document.fonts.load(`12px ${FONT}`).catch(() => {});
  drawCities();
  await setCity(S.cities[0].id);
} catch (e) { fail(e.message); }

