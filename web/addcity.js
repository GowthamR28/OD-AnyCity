// Add a city: find a place or upload a file, choose what the model runs on, start it, follow it.
const PICK = "#0b5fc4", KEYS = "city-keys";
const SIZES = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];

// A circle on the ground, close enough at city scale.
function circle([x, y], km) {
  const r = Array.from({ length: 73 }, (_, i) => { const a = (i % 72) * Math.PI / 36; return [x + km / 111.32 / Math.cos(y * Math.PI / 180) * Math.cos(a), y + km / 110.57 * Math.sin(a)]; });
  return { type: "Polygon", coordinates: [r] };
}
const feature = geometry => ({ type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry }] });

export function addCity({ $, esc, num, api, map, ready, fail, bounds, onopen, onclose, ondone, choose }) {
  const post = (path, body, signal) => api(path, { method: "POST", signal, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  let open = false, src = null, plan = null, jobs = [], missing = null, timer = 0, late = 0, running = null, told = new Set(), drawn = "", heard = 0, lost = false;
  let keys = {}; try { keys = JSON.parse(localStorage.getItem(KEYS)) ?? {}; } catch { /* storage is off */ }
  const keep = () => { try { localStorage.setItem(KEYS, JSON.stringify(keys)); } catch { /* storage is off */ } };
  const mode = name => document.querySelector(`[name=${name}]:checked`).value;
  const set = (name, value) => { document.querySelector(`[name=${name}][value=${value}]`).checked = true; };
  const usesGrid = () => mode("b-on") === "grid";

  /* the preview on the map */
  ready.then(() => {
    map.addSource("plan", { type: "geojson", data: feature(null) });
    map.addLayer({ id: "plan-fill", type: "fill", source: "plan", paint: { "fill-color": PICK, "fill-opacity": .08 } }, "suburb");
    map.addLayer({ id: "plan-line", type: "line", source: "plan", paint: { "line-color": PICK, "line-width": 1, "line-opacity": .75 } }, "suburb");
  });
  const show = fc => ready.then(() => map.getSource("plan").setData(fc ?? { type: "FeatureCollection", features: [] }));
  const look = fc => map.fitBounds(bounds(fc), { padding: innerWidth > 760 ? { top: 70, bottom: 40, left: 40, right: 420 } : { top: 70, bottom: Math.min(420, innerHeight * .58), left: 20, right: 60 }, duration: 0, pitch: 0, bearing: 0 });

  /* what the model would run on */
  function area() {
    if (src.fc) return src.fc;
    return feature(mode("b-area") === "edge" ? src.place.boundary : circle(src.place.center, +$("b-reach").value));
  }
  function sayError(text = "") { $("b-err").textContent = text; $("b-err").hidden = !text; }
  async function replan(refit) {
    clearTimeout(late); running?.abort();
    const mine = running = new AbortController(), grid = usesGrid(), size = +$("b-size").value;
    plan = null; state();
    if (grid && !(size >= .3 && size <= 10)) { sayError("Enter a cell size from 0.3 to 10 km."); return; }
    if (src.place && mode("b-area") === "reach" && !(+$("b-reach").value >= 1 && +$("b-reach").value <= 40)) { sayError("Enter a distance from 1 to 40 km."); return; }
    const zones = area();
    if (refit) { show(zones); look(zones); }
    $("b-plan").textContent = "Counting zones";
    try {
      const p = await post("api/build/plan", { zones, cell_km: grid ? size : null }, mine.signal);
      if (mine !== running || !open) return;
      plan = { ...p, input: zones }; sayError(); show(p.zones ?? zones); state();
    } catch (e) { if (e.name !== "AbortError" && mine === running) { show(zones); $("b-plan").textContent = ""; sayError(e.message); } }
  }
  const soon = refit => { plan = null; state(); clearTimeout(late); late = setTimeout(() => replan(refit), 300); };

  function state() {
    const file = !!src?.fc, grid = usesGrid();
    $("b-find").hidden = !!src; $("b-form").hidden = !src;
    if (src) {
      $("b-areas").hidden = file || !src.place.boundary; $("b-reach-row").hidden = file || mode("b-area") !== "reach";
      $("b-ons").hidden = !file || src.fc.features.length < 5; $("b-size-row").hidden = $("b-size-note").hidden = !grid;
      $("b-pop-row").hidden = grid || !file || !Object.keys(src.numbers).length;
      if (plan) $("b-plan").innerHTML = `<b>${num(plan.n)} ${grid ? "cells" : "zones"}</b> over ${num(plan.km2)} km². About ${plan.minutes < 90 ? `${plan.minutes} minutes` : `${(plan.minutes / 60).toFixed(1)} hours`} to set up.`;
    }
    $("b-go").disabled = !plan || !!missing;
    $("b-missing").textContent = missing ?? ""; $("b-missing").hidden = !missing;
  }
  function begin(next, name, km2) {
    src = next; $("b-places").innerHTML = ""; $("b-name").value = name.slice(0, 60); sayError();
    set("b-on", src.fc && src.fc.features.length >= 5 ? "zones" : "grid");
    set("b-area", src.place && !src.place.boundary ? "reach" : "edge");
    if (src.place && !src.place.boundary) { $("b-reach").value = 12; km2 = Math.PI * 144; }
    // Start with cells small enough to be useful and few enough to finish within the hour.
    $("b-size").value = SIZES.find(s => km2 / s ** 2 <= 450) ?? 10;
    $("b-pop").innerHTML = `<option value="">WorldPop 2020</option>${Object.keys(src.numbers ?? {}).map(f => `<option value="${esc(f)}" ${/pop/i.test(f) ? "selected" : ""}>Your file: ${esc(f)}</option>`).join("")}`;
    setRate(src.place?.work); state(); replan(true);
    if (src.fc) { const mine = src; post("api/build/rate", { zones: src.fc }).then(w => { if (mine === src) setRate(w); }, () => {}); }
    $("b-name").focus({ preventScroll: true });
  }
  function setRate(w) {
    src.rate = w ?? null; $("b-share").value = w ? (w.share * 100).toFixed(1) : "";
    $("b-share-note").textContent = w ? `${w.source}. Change it if you have a figure for this city.` : "Looking up the Census figure for this state.";
  }

  $("b-find").onsubmit = async e => {
    e.preventDefault();
    const q = $("b-q").value.trim(), b = $("b-search"); sayError();
    if (q.length < 3) { sayError("Type at least three letters of the city's name."); return; }
    b.disabled = true; $("b-places").innerHTML = `<li class="muted">Searching</li>`;
    try {
      const found = await api(`api/places?q=${encodeURIComponent(q)}`);
      if (src) return;
      $("b-places").innerHTML = found.map((p, i) => `<li><button type="button" data-place="${i}"><b>${esc(p.name)}</b><span>${esc(p.where)}</span></button></li>`).join("") || `<li class="muted">No place in India has this name. Check the spelling, or upload the area as a file.</li>`;
      $("b-places").onclick = ev => { const x = ev.target.closest("[data-place]"); if (!x) return; const p = found[x.dataset.place]; begin({ place: p.city ? p : { ...p, boundary: null } }, p.name, p.km2 ?? 0); };
    } catch (err) { $("b-places").innerHTML = ""; sayError(err.message); } finally { b.disabled = false; }
  };
  $("b-upload").onclick = choose;
  $("b-back").onclick = () => { src = plan = null; running?.abort(); clearTimeout(late); sayError(); show(null); state(); $("b-q").focus(); };
  $("b-size").oninput = () => soon(false); $("b-reach").oninput = () => soon(true);
  document.querySelectorAll("[name=b-area]").forEach(r => r.onchange = () => replan(true));
  document.querySelectorAll("[name=b-on]").forEach(r => r.onchange = () => replan(false));
  $("b-share").oninput = () => { $("b-share-note").textContent = "Your own figure."; };

  $("b-form").onsubmit = async e => {
    e.preventDefault();
    const name = $("b-name").value.trim(), share = +$("b-share").value / 100, field = $("b-pop").value, mine = src;
    if (name.length < 2) { sayError("Give the city a name."); $("b-name").focus(); return; }
    if (!(share >= .05 && share <= .8)) { sayError("Enter the share of residents who work, from 5% to 80%."); $("b-share").focus(); return; }
    if (!plan) return;
    $("b-go").disabled = true;
    const census = src.rate && Math.abs(src.rate.share - share) < 5e-4;
    try {
      const j = await post("api/build", { zones: plan.input, cell_km: usesGrid() ? +$("b-size").value : null, name, share: census ? src.rate.share : share, share_source: census ? src.rate.source : "the setup of this city",
        population: !usesGrid() && field ? src.numbers[field] : null, population_field: field });
      keys[j.id] = { key: j.key, name: j.name }; keep();
      if (mine === src) { src = plan = null; show(null); $("b-q").value = ""; }
      await poll();
    } catch (err) { sayError(err.message); } finally { state(); }
  };

  /* progress */
  const live = j => j.state === "queued" || j.state === "running";
  async function poll() {
    clearTimeout(timer);
    try { ({ jobs, missing } = await api("api/build")); } catch { lost = true; drawJobs(); timer = setTimeout(poll, jobs.some(live) ? 5000 : 15000); return; }
    lost = false; heard = Date.now();
    for (const id of Object.keys(keys)) if (!jobs.some(j => j.id === id)) delete keys[id];
    for (const j of jobs) if (j.state === "done" && keys[j.id] && !told.has(j.id)) { told.add(j.id); await ondone(); }
    drawJobs(); if (open) state();
    if (jobs.some(live)) timer = setTimeout(poll, document.hidden ? 15000 : 3000);
  }
  // 95 -> "2 min", 5700 -> "1 h 35 min"; long times are rounded to 5 minutes, since they are estimates
  function span(s) {
    let m = Math.max(1, Math.round(s / 60)); if (m > 20) m = Math.round(m / 5) * 5;
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
  }
  function clock(s) {
    const five = 3e5, d = new Date(Math.ceil((Date.now() + s * 1000) / five) * five), today = d.toDateString() === new Date().toDateString();
    return d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", ...(today ? {} : { weekday: "short" }) });
  }
  function tellTime(j) {
    if (j.state === "done") return { step: `${num(j.zones)} zones, ready` };
    if (lost && live(j)) return { left: "No connection to the server. Trying again", step: `Last update at ${new Date(heard).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })}. If the server has stopped, finished work is kept and the build carries on when it restarts.` };
    if (j.state === "queued") return { step: j.wait ? `Waiting for the city before it. Starts in about ${span(j.wait)}, ready around ${clock(j.wait + j.left)}` : `Starting. About ${span(j.left)} to set up` };
    if (j.state !== "running") return { step: j.step };
    return { step: j.phase ? `Step ${j.phase} of ${j.phases}: ${j.step}` : j.step, left: `${Math.floor(j.part * 100)}%. About ${span(j.left)} left, ready around ${clock(j.left)}` };
  }
  function drawJobs() {
    const rows = jobs.filter(j => j.state !== "done" || keys[j.id]);
    const shape = JSON.stringify(rows.map(j => [j.id, j.state, !!keys[j.id]])); // redrawn only when a row changes kind, so focus and the moving bar survive
    if (shape !== drawn) $("b-jobs").innerHTML = rows.map(j => `<li class="${j.state}"><b>${esc(j.name)}</b>${j.state === "done" ? `<button class="btn" data-open="${j.id}">Open</button>` : keys[j.id] ? `<button class="link" data-drop="${j.id}" aria-label="${live(j) ? "Stop" : "Clear"} ${esc(j.name)}">${live(j) ? "Stop" : "Clear"}</button>` : "<i></i>"}
      ${j.state === "running" ? `<em></em><progress max="1" aria-label="${esc(j.name)}"></progress>` : ""}<span></span></li>`).join("");
    drawn = shape;
    rows.forEach((j, i) => {
      const li = $("b-jobs").children[i], t = tellTime(j);
      li.querySelector("span").textContent = t.step;
      if (j.state === "running") { li.querySelector("em").textContent = t.left; li.querySelector("progress").value = j.part; }
    });
    $("b-away").hidden = lost || !rows.some(j => live(j) && keys[j.id]);
    $("b-jobs").hidden = !rows.length;
    const mine = rows.filter(j => keys[j.id]), j = mine.find(x => x.state === "done") ?? mine.find(x => x.state === "running") ?? mine.find(x => x.state === "failed") ?? mine[0], chip = $("b-chip");
    chip.hidden = !j || open; if (!j) return;
    chip.dataset.id = j.state === "done" ? j.id : "";
    const text = `<b>${esc(j.name)}</b> ${{ done: "is ready. Open", running: lost ? "has no connection" : `${Math.floor(j.part * 100)}%, ${span(j.left)} left`, failed: "stopped", queued: "is waiting" }[j.state]}`;
    if (chip.innerHTML !== text) chip.innerHTML = text;
  }
  function enter(id) { delete keys[id]; keep(); close(false); drawJobs(); onopen(id); }
  $("b-chip").onclick = e => { const id = e.currentTarget.dataset.id; if (id) enter(id); else start(); };
  $("b-jobs").onclick = async e => {
    const go = e.target.closest("[data-open]")?.dataset.open, id = e.target.closest("[data-drop]")?.dataset.drop;
    if (go) enter(go);
    if (id) { e.target.disabled = true; try { await api(`api/build/${id}`, { method: "DELETE", headers: { "x-key": keys[id].key } }); } catch (err) { fail(err.message); } setTimeout(poll, 1500); }
  };

  function start(file) {
    if (!open) { open = true; $("builder").hidden = false; $("add").setAttribute("aria-expanded", "true"); onclose(false); }
    if (file) begin({ fc: file.fc, numbers: file.numbers ?? {} }, file.name, file.km2); else { state(); if (!src) $("b-q").focus({ preventScroll: true }); }
    poll();
  }
  function close(back = true) {
    if (!open) return;
    open = false; src = plan = null; running?.abort(); clearTimeout(late); show(null); sayError(); $("b-places").innerHTML = "";
    $("builder").hidden = true; $("add").setAttribute("aria-expanded", "false"); drawJobs(); onclose(true, back);
    if (back) $("add").focus({ focusVisible: false });
  }
  $("add").onclick = () => open ? close() : start(); $("b-close").onclick = () => close();
  poll();
  return { start, close, get open() { return open; } };
}
