"""Set up a new city: find its boundary, cut it into a grid (or take the user's zones), queue it, run it.

One city is built at a time, by tools/build_city.py in its own low-priority process. Everything a job
needs is in cities/_jobs/<id>/, so a restarted server carries on where it stopped.
"""
from __future__ import annotations

import importlib.util
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

import geopandas as gpd
import numpy as np
import psutil
import requests
import shapely

from .engine import ZoneError

ROOT = Path(__file__).resolve().parent.parent


def read_env(path: Path) -> dict[str, str]:
    if not path.exists():
        return {}
    pairs = (l.split("=", 1) for l in path.read_text(encoding="utf-8-sig").splitlines() if "=" in l and not l.lstrip().startswith("#"))
    return {k.strip(): v.strip().strip("\"'") for k, v in pairs}


def setting(name: str) -> str:
    """A setting from the environment, else from .env, read each time so a new key needs no restart."""
    return os.environ.get(name) or read_env(ROOT / ".env").get(name, "")


CITIES_DIR = Path(setting("OD_CITIES") or ROOT / "cities")
JOBS = CITIES_DIR / "_jobs"
RATES = json.loads((Path(__file__).parent / "work_rates.json").read_text(encoding="utf-8"))["percent"]
MIN_CELLS, MAX_CELLS, MAX_KM2, MAX_WAITING, RUNS = 5, 1000, 6000, 5, int(setting("OD_RUNS") or 10)
AGENT = {"User-Agent": "desire-lines-od-tool/1.0"}
ACTIVE = {"queued", "running"}


def missing() -> str | None:
    """Why this server cannot set up cities, or None when it can."""
    repo = setting("OD_MODEL_REPO")
    if not repo or not (Path(repo) / "generate_od").is_dir():
        return "This server does not have the model installed, so it cannot set up new cities. Its administrator needs to set OD_MODEL_REPO."
    if not all(importlib.util.find_spec(m) for m in ("torch", "open_clip", "rasterio")):
        return "This server does not have the model's Python packages. Its administrator needs to install requirements-model.txt."
    if not setting("ESRI_KEY") and not setting("OD_TILE_URL"):
        return "This server has no key for satellite images yet, so it cannot start. Its administrator needs to add ESRI_KEY to the .env file."
    return None


# ---------- finding a place ----------
_place_lock, _last, _places = threading.Lock(), [0.0], {}


def _ask(path: str, **params):
    """OpenStreetMap's public search allows one request a second for the whole server."""
    with _place_lock:
        time.sleep(max(0.0, _last[0] + 1.1 - time.time()))
        try:
            r = requests.get(f"https://nominatim.openstreetmap.org/{path}", params={"format": "jsonv2", "addressdetails": 1, "accept-language": "en", **params}, headers=AGENT, timeout=15)
            r.raise_for_status()
            return r.json()
        except (requests.RequestException, ValueError):
            raise ZoneError("The place search did not answer. Try again in a minute, or upload the boundary as a file.")
        finally:
            _last[0] = time.time()


def rate(state: str | None) -> dict:
    known = state in RATES
    return {"share": round(RATES[state if known else "India"] / 100, 4), "source": f"Census 2011, urban {state if known else 'India'}"}


CITY_KM2 = 3000  # a boundary larger than this is a district or a state, not a city


def places(q: str) -> list[dict]:
    """Indian places by name, each with a centre and, where OpenStreetMap has one, its boundary."""
    q = " ".join(q.split())[:80]
    if len(q) < 3:
        raise ZoneError("Type at least three letters of the city's name.")
    if q.lower() in _places:
        return _places[q.lower()]
    ask = lambda text: [_place(x) for x in _ask("search", q=text, countrycodes="in", polygon_geojson=1, polygon_threshold=.0003, limit=10)
                        if x["category"] in ("place", "boundary") and x["name"]]
    found = ask(q)
    top = max(found, key=lambda p: p["rank"], default=None)
    if top and not any(p["boundary"] and p["km2"] <= CITY_KM2 and _near(p, top) for p in found):  # often only the district is under the plain name
        found += [{**p, "name": re.sub(r"\s+(city\s+)?municipal corporation$", "", p["name"], flags=re.I)} for p in ask(f"{q} Municipal Corporation") if p["boundary"]]
    out = []
    for p in sorted(found, key=lambda p: (not p["city"], p["boundary"] is None)):
        same = next((o for o in out if o["name"] == p["name"] and _near(o, p)), None)
        if not same:
            out.append(p)
        else:  # a district named after its city adds nothing; a mapped centre beats the middle of a boundary
            same["rank"] = max(same["rank"], p["rank"])
            if not p["boundary"]:
                same["center"] = p["center"]
    if len(_places) > 300:
        _places.clear()
    _places[q.lower()] = sorted(out, key=lambda p: -p["rank"])[:8]
    return _places[q.lower()]


def _near(a: dict, b: dict) -> bool:
    return np.hypot(a["center"][0] - b["center"][0], a["center"][1] - b["center"][1]) < .4


def _place(x: dict) -> dict:
    a, km2, line = x.get("address", {}), None, None
    if x["category"] == "boundary" and x["geojson"]["type"] in ("Polygon", "MultiPolygon"):
        g = gpd.GeoSeries([shapely.make_valid(shapely.geometry.shape(x["geojson"]))], crs=4326)
        km2, line = max(1, round(float(g.to_crs(g.estimate_utm_crs()).area.iloc[0]) / 1e6)), x["geojson"]
    where = dict.fromkeys(v for v in (a.get("state_district"), a.get("state")) if v and v != x["name"])
    return {"name": x["name"], "where": ", ".join(where), "center": [round(float(x["lon"]), 5), round(float(x["lat"]), 5)], "km2": km2, "boundary": line,
            "city": not line or km2 <= CITY_KM2, "rank": x.get("importance") or 0, "work": rate(a.get("state") or x["name"])}


def state_of(z: gpd.GeoDataFrame) -> str | None:
    p = z.to_crs(4326).union_all().representative_point()
    try:
        return _ask("reverse", lat=round(p.y, 3), lon=round(p.x, 3), zoom=5).get("address", {}).get("state")
    except ZoneError:
        return None


# ---------- planning ----------
def km2_of(z: gpd.GeoDataFrame) -> np.ndarray:
    return z.to_crs(z.estimate_utm_crs()).area.values / 1e6


def column(i: int) -> str:
    s = ""
    while i >= 0:
        s, i = chr(65 + i % 26) + s, i // 26 - 1
    return s


def grid(area: gpd.GeoDataFrame, km: float) -> gpd.GeoDataFrame:
    """Square cells of `km` over the area, clipped to it. Slivers under a quarter of a cell join a neighbour."""
    utm = area.estimate_utm_crs()
    shape = shapely.make_valid(area.to_crs(utm).union_all())
    x0, y0, x1, y1 = shape.bounds
    if shape.area / 1e6 / km ** 2 > MAX_CELLS * 1.3 or (x1 - x0) * (y1 - y0) / 1e6 / km ** 2 > 60000:
        raise ZoneError(f"That makes more than {MAX_CELLS:,} cells. Choose a larger cell size.")
    s = km * 1000
    nx, ny = int(np.ceil((x1 - x0) / s)), int(np.ceil((y1 - y0) / s))
    i, j = (v.ravel() for v in np.meshgrid(np.arange(nx), np.arange(ny)))
    boxes = shapely.box(x0 + i * s, y1 - (j + 1) * s, x0 + (i + 1) * s, y1 - j * s)
    shapely.prepare(shape)
    hit = shapely.intersects(shape, boxes)
    i, j = i[hit], j[hit]
    cut = shapely.intersection(boxes[hit], shape)
    size = shapely.area(cut)
    keep = size >= s * s / 4
    if keep.any():
        at = {(a, b): k for k, (a, b) in enumerate(zip(i, j)) if keep[k]}
        for k in np.flatnonzero(~keep & (size > 0)):
            beside = [at[p] for p in ((i[k] - 1, j[k]), (i[k] + 1, j[k]), (i[k], j[k] - 1), (i[k], j[k] + 1)) if p in at]
            if beside:
                best = max(beside, key=lambda b: shapely.length(shapely.intersection(cut[k], cut[b])))
                cut[best] = shapely.union(cut[best], cut[k])
    names = [f"{column(a)}{b + 1}" for a, b in zip(i[keep], j[keep])]
    return gpd.GeoDataFrame({"name": names}, geometry=[polygons(g) for g in cut[keep]], crs=utm)


def polygons(g):
    """Only the areas of a shape: cutting can leave loose lines behind."""
    parts = [p for p in shapely.get_parts(g) if p.geom_type == "Polygon"] if g.geom_type == "GeometryCollection" else [g]
    return parts[0] if len(parts) == 1 else shapely.union_all(parts)


PHASES = ("population", "images", "model", "saving")


def seconds(n: int, runs: int | None = None) -> dict[str, float]:
    """Expected time of each stage. Measured on a 14-core laptop without a graphics card: about 75 s a run
    at 100 cells and 450 s at 739. Once this server has built a city, its own speed corrects the model's part."""
    pace = (read(JOBS / "pace.json") or {}).get("model", 1)
    return {"population": 20, "images": 60 + .35 * n, "model": (RUNS if runs is None else runs) * (15 + .6 * n) * pace, "saving": 10}


def minutes(n: int) -> int:
    return max(1, round(sum(seconds(n).values()) / 60))


def progress(j: dict, s: dict, ahead: float, now: float) -> dict:
    """A job's status with the seconds left, moved on by the time since the build last reported.

    The build reports only when a piece of work ends, and one model run can take ten minutes. In between, the
    figures advance at the expected speed and then hold, so a slow piece never shows as finished."""
    if s["state"] == "queued":
        return {**s, "left": sum(seconds(j["n"], j["runs"]).values()), "wait": ahead}
    if s["state"] != "running":
        return s
    left = s.get("left") or sum(seconds(j["n"], j["runs"]).values())
    gone = min(max(0, now - s.get("at", now)), s.get("next", 0), left)
    return {**s, "left": left - gone, "part": round(s["part"] + (1 - s["part"]) * gone / left, 4)}


def check(z: gpd.GeoDataFrame) -> None:
    n, km2 = len(z), float(km2_of(z).sum())
    if n < MIN_CELLS:
        raise ZoneError(f"The model needs at least {MIN_CELLS} zones and this has {n}. Choose a smaller cell size.")
    if n > MAX_CELLS:
        raise ZoneError(f"That is {n:,} zones and the limit is {MAX_CELLS:,}. Choose a larger cell size.")
    if km2 > MAX_KM2:
        raise ZoneError(f"This area is {km2:,.0f} km² and the limit is {MAX_KM2:,} km². Choose the city instead of its district or region.")
    x0, y0, x1, y1 = z.to_crs(4326).total_bounds
    if not (67 <= x0 and x1 <= 98.5 and 6 <= y0 and y1 <= 38):
        raise ZoneError("This area is outside India.")


def check_overlap(z: gpd.GeoDataFrame) -> None:
    u = z.to_crs(z.estimate_utm_crs())
    if u.area.sum() > 1.03 * u.union_all().area:
        raise ZoneError("Some zones overlap, so the same people would be counted twice. Remove the overlaps, or use a grid.")


# ---------- jobs ----------
def write(path: Path, data: dict) -> None:
    tmp = path.with_suffix(f".{os.getpid()}-{threading.get_ident()}.tmp")
    tmp.write_text(json.dumps(data), encoding="utf-8")
    for _ in range(20):  # Windows refuses to replace a file that is being read
        try:
            tmp.replace(path)
            return
        except PermissionError:
            time.sleep(.05)
    tmp.replace(path)


def read(path: Path) -> dict | None:
    for _ in range(20):
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except PermissionError:
            time.sleep(.05)
        except (OSError, ValueError):
            return None
    return None


def jobs() -> list[dict]:
    out = []
    for p in JOBS.glob("*/job.json"):
        j, s = read(p), read(p.parent / "status.json")
        if j and s:
            out.append((j["made"], p.parent.name, j, s))
    rows, ahead, now = [], 0.0, time.time()
    for made, cid, j, s in sorted(out, key=lambda x: x[:2]):
        s = progress(j, s, ahead, now)
        ahead += s.get("left", 0) if s["state"] in ACTIVE else 0
        rows.append({"id": cid, "name": j["name"], "zones": j["n"], "made": made, **s})
    return rows


def submit(z: gpd.GeoDataFrame, spec: dict, taken: set[str], names: set[str]) -> dict:
    why = missing()
    if why:
        raise ZoneError(why)
    if sum(j["state"] in ACTIVE for j in jobs()) >= MAX_WAITING:
        raise ZoneError(f"{MAX_WAITING} cities are already waiting. Try again when one has finished.")
    names = {x.lower() for x in names} | {j["name"].lower() for j in jobs()}
    if spec["name"].lower() in names:
        spec["name"] = f"{spec['name']} ({spec['unit']})"
    base = re.sub(r"[^a-z0-9]+", "-", spec["name"].lower()).strip("-")[:40] or "city"
    k, cid, title = 1, base, spec["name"]
    while cid in taken or (JOBS / cid).exists() or spec["name"].lower() in names:
        k += 1
        cid, spec["name"] = f"{base}-{k}", f"{title} {k}"
    d = JOBS / cid
    d.mkdir(parents=True)
    key = secrets.token_urlsafe(16)  # only the browser that asked for the city can stop it
    z.to_crs(4326).to_file(d / "zones.gpkg", driver="GPKG")
    write(d / "status.json", {"state": "queued", "step": "Waiting to start", "part": 0})
    write(d / "job.json", {**spec, "n": len(z), "made": time.time(), "key": key, "runs": RUNS})
    return {"id": cid, "key": key, "name": spec["name"]}


def drop(cid: str, key: str) -> None:
    """Stop a job, or clear a failed one."""
    d = JOBS / cid
    j = read(d / "job.json") if re.fullmatch(r"[a-z0-9-]+", cid) else None
    if not j or not secrets.compare_digest(j["key"], key):
        raise ZoneError("Only the browser that started this city can remove it.")
    s = read(d / "status.json") or {}
    if s.get("state") == "running":
        (d / "stop").touch()  # the keeper ends the process, then clears the folder
    else:
        shutil.rmtree(d, ignore_errors=True)


# ---------- running ----------
def _alive(lock: Path) -> bool:
    try:
        pid, made = lock.read_text().split()
        return abs(psutil.Process(int(pid)).create_time() - float(made)) < 1
    except (OSError, ValueError, psutil.Error):
        return False


def _hold(lock: Path) -> bool:
    """One server process looks after the queue, even when several share the folder."""
    me = f"{os.getpid()} {psutil.Process().create_time()}"
    for _ in range(2):
        try:
            with open(lock, "x") as f:
                f.write(me)
            return True
        except FileExistsError:
            if _alive(lock):
                return lock.read_text() == me
            lock.unlink(missing_ok=True)
    return False


def _end(p: subprocess.Popen) -> None:
    try:
        kids = psutil.Process(p.pid).children(recursive=True)
    except psutil.Error:
        kids = []
    for q in (*kids, p):
        try:
            q.kill()
        except (psutil.Error, OSError):
            pass
    p.wait()


def _run(cid: str) -> None:
    d = JOBS / cid
    write(d / "status.json", {"state": "running", "step": "Starting", "part": 0})
    low = {"creationflags": subprocess.BELOW_NORMAL_PRIORITY_CLASS | subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONIOENCODING": "utf-8", "OD_CITIES": str(CITIES_DIR)}
    with open(d / "log.txt", "a", encoding="utf-8") as log:
        p = subprocess.Popen([sys.executable, "-W", "ignore", str(ROOT / "tools" / "build_city.py"), cid], cwd=ROOT, stdout=log, stderr=log, env=env, **low)
        while p.poll() is None:
            if (d / "stop").exists():
                _end(p)
                break
            time.sleep(1)
    if (d / "stop").exists():
        shutil.rmtree(d, ignore_errors=True)
        return
    s = read(d / "status.json") or {}
    if p.returncode or s.get("state") == "running":
        write(d / "status.json", {"state": "failed", "step": s.get("error") or "Setting up this city stopped unexpectedly. The server's log has the details.", "part": 0})


def keep() -> None:
    """The queue: runs in a thread for as long as the server does."""
    while True:
        try:
            JOBS.mkdir(parents=True, exist_ok=True)
            if _hold(JOBS / "lock"):
                # The holder is the only runner, so a job marked running was cut off by a restart.
                todo = next((j for j in jobs() if j["state"] in ACTIVE), None)
                if todo and not missing():
                    _run(todo["id"])
                    continue
        except Exception as e:  # the queue must outlive one bad job
            print("city queue:", type(e).__name__, e, flush=True)
        time.sleep(2)


def start() -> None:
    threading.Thread(target=keep, daemon=True, name="city-queue").start()
