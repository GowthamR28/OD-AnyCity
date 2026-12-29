"""Build one queued city: population, satellite images, model runs, then the files the app reads.

    python tools/build_city.py <job id>        (the server starts this; see server/build.py)

Follows GlODGen: the same images, image model, trip model and averaging. What differs: tiles are
fetched a few at a time and kept once, failed downloads stop the job instead of looping for ever,
and WorldPop is read for the whole city at once instead of zone by zone.
"""
import io
import os
import shutil
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import geopandas as gpd
import numpy as np
import psutil
import requests

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from server.build import AGENT, CITIES_DIR, JOBS, PHASES, polygons, read, seconds, setting, write  # noqa: E402

ESRI = "https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/WMTS/1.0.0/default028mm/MapServer/tile/41468/15/{y}/{x}?token={key}"
WORLDPOP = "https://worldpop.arcgis.com/arcgis/rest/services/WorldPop_Total_Population_100m/ImageServer/exportImage"
PIXEL = 0.0008333323579634333  # WorldPop's 100 m pixel, in degrees


class Stop(Exception):
    """A failure worded for the user."""


def watch_parent():
    parent = psutil.Process(os.getppid())
    def look():
        while parent.is_running():
            time.sleep(2)
        for c in psutil.Process().children(recursive=True):
            c.kill()
        os._exit(1)
    threading.Thread(target=look, daemon=True).start()


def tell(job, phase, step, part=0.0, left=None, unit=0.0):
    """Report progress. `part` of this stage is done, `left` seconds of it remain (measured, if known) and
    the next report is due in `unit` seconds. The bar follows time, so a stage fills as much of it as it takes."""
    spec = read(job / "job.json")
    need, k = seconds(spec["n"], spec["runs"]), PHASES.index(phase)
    before, after = sum(need[p] for p in PHASES[:k]), sum(need[p] for p in PHASES[k + 1:])
    left = need[phase] * (1 - part) if left is None else left
    write(job / "status.json", {"state": "running", "phase": k + 1, "phases": len(PHASES), "step": step, "at": time.time(),
                                "part": round((before + need[phase] * part) / sum(need.values()), 4), "left": round(left + after, 1), "next": round(unit, 1)})


# ---------- population ----------
def worldpop(zones):
    """People in each zone, WorldPop 2020. Every 100 m pixel is counted once, in the zone its centre is in."""
    from rasterio.features import rasterize
    from rasterio.io import MemoryFile
    z = zones.to_crs(4326)
    x0, y0, x1, y1 = z.total_bounds
    pop, seen, side = np.zeros(len(z)), np.zeros(len(z)), 1000
    nx, ny = int(np.ceil((x1 - x0) / PIXEL)) + 1, int(np.ceil((y1 - y0) / PIXEL)) + 1
    for i in range(0, nx, side):
        for j in range(0, ny, side):
            w, h = min(side, nx - i), min(side, ny - j)
            box = (x0 + i * PIXEL, y1 - (j + h) * PIXEL, x0 + (i + w) * PIXEL, y1 - j * PIXEL)
            ask = {"f": "image", "format": "tiff", "pixelType": "F32", "noData": 0, "time": 1577836800000, "interpolation": "RSP_NearestNeighbor",
                   "bbox": ",".join(map(str, box)), "bboxSR": 4326, "imageSR": 4326, "size": f"{w},{h}"}
            for attempt in range(5):
                try:
                    r = requests.get(WORLDPOP, params=ask, headers=AGENT, timeout=90)
                    r.raise_for_status()
                    with MemoryFile(r.content) as m, m.open() as d:
                        a = d.read(1) * (d.res[0] * d.res[1]) / PIXEL ** 2
                        where = rasterize(((g, k + 1) for k, g in enumerate(z.geometry)), out_shape=a.shape, transform=d.transform, fill=0, dtype="int32")
                    break
                except Exception as e:
                    print("worldpop", type(e).__name__, flush=True)
                    time.sleep(3 * (attempt + 1))
            else:
                raise Stop("WorldPop, the population source, did not answer. Try again later, or use a population field from your own file.")
            a = np.where(np.isfinite(a) & (a > 0), a, 0)
            pop += np.bincount(where.ravel(), a.ravel(), len(z) + 1)[1:]
            seen += np.bincount(where.ravel(), minlength=len(z) + 1)[1:]
    # A zone too small to hold a pixel centre takes the average density of the area.
    km2, none = zones.to_crs(zones.estimate_utm_crs()).area.values, seen == 0
    if none.any() and (~none).any():
        pop[none] = km2[none] * pop[~none].sum() / km2[~none].sum()
    if pop.sum() <= 0:
        raise Stop("WorldPop has no people in this area. Check that the zones are in the right place.")
    return pop


# ---------- satellite images ----------
def images(job, zones, repo):
    """RemoteCLIP features of each zone's satellite image, cut out the way GlODGen does."""
    out = job / "features.npy"
    if out.exists():
        return
    import open_clip
    import torch
    from PIL import Image
    from generate_od.sateimgs import concat_img_one_region
    from generate_od.utils import get_YX_area
    z, tiles = get_YX_area(zones[["geometry"]].to_crs(4326).reset_index(drop=True))
    url, key, folder = setting("OD_TILE_URL") or ESRI, setting("ESRI_KEY"), job / "tiles"
    folder.mkdir(exist_ok=True)
    session = requests.Session()

    def fetch(name):
        f = folder / name
        if f.exists():
            return True
        y, x = name.split("_")
        for attempt in range(4):
            try:
                r = session.get(url.format(x=x, y=y, key=key), headers=AGENT, timeout=30)
                if r.status_code in (401, 403, 498, 499):
                    return "key"
                r.raise_for_status()
                Image.open(io.BytesIO(r.content)).verify()
                f.with_suffix(".part").write_bytes(r.content)
                f.with_suffix(".part").replace(f)
                return True
            except Exception as e:  # never print the error itself: its text holds the address with the key
                print("tile", name, type(e).__name__, flush=True)
                time.sleep(1 + 2 * attempt)
        return False

    bad, t0, reading = 0, time.time(), .17 * len(z)
    with ThreadPoolExecutor(6) as pool:
        for k, ok in enumerate(pool.map(fetch, tiles), 1):
            if ok == "key":
                pool.shutdown(wait=False, cancel_futures=True)
                raise Stop("The satellite image service refused this server's key. Its administrator needs to check ESRI_KEY.")
            bad += not ok
            if bad > max(5, len(tiles) * .02):
                pool.shutdown(wait=False, cancel_futures=True)
                raise Stop("Too many satellite images could not be downloaded. Try again later.")
            if k % 10 == 0 or k == len(tiles):
                tell(job, "images", f"Getting satellite images, {k:,} of {len(tiles):,}", .5 * k / len(tiles), (time.time() - t0) / k * (len(tiles) - k) + reading)

    model, _, prepare = open_clip.create_model_and_transforms("RN50")
    model.load_state_dict(torch.load(repo / "checkpoints/models--chendelong--RemoteCLIP/RemoteCLIP-RN50.pt", map_location="cpu"))
    Image.MAX_IMAGE_PIXELS = None  # large zones make large pictures; these are our own
    feats, t0 = [], time.time()
    for i in range(len(z)):
        files = {t: io.BytesIO((folder / t).read_bytes()) for t in z.Y_X.iloc[i] if (folder / t).exists()}
        got = concat_img_one_region((z.iloc[[i]], z.Y_X.iloc[i], files)) if files else None
        if not isinstance(got, tuple):
            raise Stop(f"There is no satellite image for the zone {zones.name.iloc[i]}. Remove it, or choose a different cell size.")
        with torch.no_grad():
            feats.append(model.encode_image(prepare(Image.open(got[1])).unsqueeze(0)).squeeze().numpy())
        if i % 5 == 0:
            tell(job, "images", f"Reading satellite images, {i + 1:,} of {len(z):,}", .5 + .5 * (i + 1) / len(z), (time.time() - t0) / (i + 1) * (len(z) - i - 1))
    np.save(job / "features.part.npy", np.stack(feats))
    (job / "features.part.npy").replace(out)
    shutil.rmtree(folder, ignore_errors=True)


# ---------- the whole job ----------
def tool(*args):
    r = subprocess.run([sys.executable, "-W", "ignore", *map(str, args)], cwd=ROOT)
    if r.returncode:
        raise RuntimeError(f"{Path(args[0]).name} failed")


def main(cid):
    job = JOBS / cid
    spec, repo = read(job / "job.json"), Path(setting("OD_MODEL_REPO")).resolve()
    sys.path.insert(0, str(repo))
    zones, regions, work = gpd.read_file(job / "zones.gpkg"), job / "regions.gpkg", job / "runs"
    if not regions.exists():
        tell(job, "population", "Counting residents")
        zones["population"] = worldpop(zones) if "population" not in zones else zones.population.astype(float)
        zones.to_file(job / "regions.part.gpkg", driver="GPKG")
        (job / "regions.part.gpkg").replace(regions)
    zones = gpd.read_file(regions)
    images(job, zones, repo)

    runs, t0 = spec["runs"], time.time()
    done = lambda: len([f for f in work.glob("sample_*.npy") if ".tmp" not in f.name])
    had, one = done(), seconds(len(zones), 1)["model"]
    tell(job, "model", f"Running the model, {min(had + 1, runs)} of {runs}", had / runs, one * (runs - had), one)
    p = subprocess.Popen([sys.executable, "-W", "ignore", str(ROOT / "tools/run_model.py"), "sample", "--repo", str(repo), "--regions", str(regions), "--features", str(job / "features.npy"),
                          "--work", str(work), "--seeds", f"0-{runs - 1}", "--threads", str(max(1, (os.cpu_count() or 2) // 2))], cwd=ROOT)
    last = had
    while p.poll() is None:
        time.sleep(1)
        n = done()
        if n != last and n < runs:
            each = (time.time() - t0) / (n - had)
            tell(job, "model", f"Running the model, {n + 1} of {runs}", n / runs, each * (runs - n), each)
        last = n
    if p.returncode:
        raise RuntimeError("run_model.py failed")
    if runs - had >= 3:  # enough runs to learn this server's speed for the next estimate
        old = (read(JOBS / "pace.json") or {}).get("model", 1)
        write(JOBS / "pace.json", {"model": round(min(20, max(.02, (time.time() - t0) / (runs - had) / one * old)), 3)})

    tell(job, "saving", "Saving the city")
    tool("tools/run_model.py", "combine", "--repo", repo, "--work", work)
    fresh = CITIES_DIR / "_new"
    shutil.rmtree(fresh / cid, ignore_errors=True)
    tool("tools/prepare_city.py", cid, "--name", spec["name"], "--od", work / "od.npy", "--regions", regions, "--participation", spec["share"], "--source", spec["share_source"],
         "--population-source", spec["population_source"], "--zones", regions, "--zone-name", "name", "--zones-label", spec["label"], "--kind", spec["kind"], "--exact", "--out", fresh)
    (fresh / cid).replace(CITIES_DIR / cid)  # appears in the app complete or not at all
    write(job / "status.json", {"state": "done", "step": "Ready", "part": 1})
    for f in (regions, job / "features.npy", job / "zones.gpkg"):
        f.unlink(missing_ok=True)
    shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    watch_parent()
    try:
        main(sys.argv[1])
    except Exception as e:
        words = str(e) if isinstance(e, Stop) else None
        if not words:
            import traceback
            traceback.print_exc()
        write(JOBS / sys.argv[1] / "status.json", {"state": "running", "step": "", "part": 0, "error": words})
        sys.exit(1)
