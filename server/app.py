"""OD tool server: cities, zone upload, estimates. Run: uvicorn server.app:app"""
from __future__ import annotations

import json
import re
import sqlite3
import tempfile
import zipfile
from contextlib import asynccontextmanager, closing
from pathlib import Path

import geopandas as gpd
import numpy as np
import pandas as pd
from fastapi import FastAPI, File, Header, HTTPException, Request, UploadFile
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import build
from .engine import City, ZoneError, clean_zones, estimate

ROOT = Path(__file__).resolve().parent.parent
MAX_UPLOAD = 25 * 1024 * 1024
MAX_UNZIPPED = 200 * 1024 * 1024
NAME_COLUMNS = ["name", "zone_name", "ward_name", "taz_name", "taz", "taz_id", "zone", "zone_id", "ward_no", "ward", "zone_no", "id"]
MAX_FIELDS = 20

CITIES = {p.parent.name: City.load(p.parent) for p in sorted((ROOT / "data").glob("*/city.json"))}

MAX_BODY = MAX_UPLOAD + 1024 * 1024
ADDED: dict[str, City] = {}


def all_cities() -> dict[str, City]:
    """The cities shipped with the tool, then those added on this server (by any of its processes)."""
    here = {p.parent.name: p.parent for p in sorted(build.CITIES_DIR.glob("[!_]*/city.json"))}
    for k in [k for k in ADDED if k not in here]:
        del ADDED[k]
    for k, p in here.items():
        if k not in ADDED and k not in CITIES:
            ADDED[k] = City.load(p)
    return {**CITIES, **ADDED}


class BodyLimit:
    """Refuse oversized requests before they are held in memory."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        big = JSONResponse({"detail": "This is larger than 25 MB. Simplify the boundaries and try again."}, status_code=413)
        size = dict(scope["headers"]).get(b"content-length", b"0")
        if not size.isdigit() or int(size) > MAX_BODY:
            return await big(scope, receive, send)
        got = 0

        async def counted():
            nonlocal got
            m = await receive()
            got += len(m.get("body", b""))
            if got > MAX_BODY:
                raise HTTPException(413, "This is larger than 25 MB. Simplify the boundaries and try again.")
            return m
        await self.app(scope, counted, send)


@asynccontextmanager
async def life(_):
    build.start()
    yield


app = FastAPI(title="OD tool", lifespan=life, docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(GZipMiddleware, minimum_size=2000, compresslevel=1)
app.add_middleware(BodyLimit)


@app.exception_handler(ZoneError)
async def zone_error(_: Request, exc: ZoneError):
    return JSONResponse({"detail": str(exc)}, status_code=422)


def as_names(col) -> list[str]:
    out = []
    for i, v in enumerate(col):
        if isinstance(v, float) and v.is_integer():
            v = int(v)
        s = "" if v is None or v != v else str(v).strip()
        out.append(s[:80] or f"Zone {i + 1}")
    return out


def name_fields(z: gpd.GeoDataFrame) -> tuple[dict[str, list[str]], str | None]:
    """Every field that could name the zones, and the likeliest one."""
    fields = {str(c): as_names(z[c]) for c in z.columns if c != z.geometry.name
              and z[c].notna().any() and z[c].astype(str).str.strip().ne("").any()}
    lower = {c.lower(): c for c in reversed(fields)}
    best = next((lower[w] for w in NAME_COLUMNS if w in lower), None)
    keep = list(fields)[:MAX_FIELDS]
    if best and best not in keep:
        keep[-1] = best
    return {c: fields[c] for c in keep}, best


DAMAGED = "The file could not be read. Check that it opens in QGIS, then upload it again."
KML_START = re.compile(rb"\A(?:\xef\xbb\xbf)?\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--.*?-->\s*)*<(?:\w+:)?kml[\s>]", re.S)


def read_checked(path: Path) -> gpd.GeoDataFrame:
    """Read a file only if its content is what its name says.

    GDAL picks a reader from the content, and some of its formats are instructions to open other files
    or addresses. So a renamed one must never reach it.
    """
    ext, head = path.suffix.lower(), path.read_bytes()[:65536]
    if ext in {".geojson", ".json"}:  # no GDAL at all
        d = json.loads(path.read_text(encoding="utf-8-sig"))
        fs = d["features"] if d.get("type") == "FeatureCollection" else [d if d.get("type") == "Feature" else {"type": "Feature", "properties": {}, "geometry": d}]
        crs = ((d.get("crs") or {}).get("properties") or {}).get("name") or 4326
        fs = [{"type": "Feature", "properties": f.get("properties") or {}, "geometry": f.get("geometry")} for f in fs]
        return gpd.GeoDataFrame.from_features(fs, crs=crs) if fs else gpd.GeoDataFrame(geometry=[], crs=4326)
    if ext == ".kml":
        if not KML_START.match(head) or b"<!DOCTYPE" in head or b"<OGR" in path.read_bytes():
            raise ZoneError("This is not a KML file. Export the zones again as KML or GeoJSON.")
    elif ext == ".gpkg":
        if not head.startswith(b"SQLite format 3\0"):
            raise ZoneError("This is not a GeoPackage. Export the zones again as GeoPackage or GeoJSON.")
        with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as db:
            odd = [r[0] for r in db.execute("select sql from sqlite_master where sql like 'create virtual table%'") if not re.search(r"using\s+[\"']?rtree", r[0], re.I)]
        if odd:
            raise ZoneError("This GeoPackage links to other data. Export only the zones to a new file.")
    elif ext == ".shp":
        if not head.startswith(b"\x00\x00\x27\x0a"):
            raise ZoneError("The .shp file in the zip is not a shapefile. Zip it again and retry.")
    return gpd.read_file(path)


def read_upload(path: Path) -> gpd.GeoDataFrame:
    ext = path.suffix.lower()
    try:
        if ext == ".zip":
            return read_zip(path)
        if ext in {".geojson", ".json", ".kml", ".gpkg"}:
            return read_checked(path)
    except ZoneError:
        raise
    except Exception:
        raise ZoneError(DAMAGED)
    raise ZoneError("Use GeoJSON, KML, GeoPackage or a zipped shapefile.")


def read_zip(path: Path) -> gpd.GeoDataFrame:
    try:
        with zipfile.ZipFile(path) as f:
            infos = [i for i in f.infolist() if not i.filename.startswith("__MACOSX") and not i.is_dir()]
            if sum(i.file_size for i in infos) > MAX_UNZIPPED:
                raise ZoneError("The unzipped file is larger than 200 MB.")
            main = next((i for i in infos if i.filename.lower().endswith((".shp", ".geojson", ".gpkg", ".kml"))), None)
            if not main:
                raise ZoneError("No shapefile found in the zip. Include the .shp, .shx, .dbf and .prj files.")
            stem, kind = main.filename.rsplit(".", 1)
            wanted = {"shp", "shx", "dbf", "prj", "cpg"} if kind.lower() == "shp" else {kind.lower()}
            for i in infos:  # written under our own names, so a path inside the zip cannot place a file elsewhere
                s, _, e = i.filename.rpartition(".")
                if s.lower() == stem.lower() and e.lower() in wanted:
                    with f.open(i) as src:
                        (path.parent / f"inside.{e.lower()}").write_bytes(src.read(MAX_UNZIPPED))
    except (zipfile.BadZipFile, RuntimeError):
        raise ZoneError("The zip file is damaged or has a password. Zip the shapefile again and retry.")
    return read_checked(path.parent / f"inside.{kind.lower()}")


def number_fields(z: gpd.GeoDataFrame) -> dict[str, list[float]]:
    """Fields that could hold a population: a number of at least 0 in every zone."""
    out = {}
    for c in z.columns:
        if c == z.geometry.name or len(out) >= MAX_FIELDS:
            continue
        v = pd.to_numeric(z[c].astype(str).str.replace(",", ""), errors="coerce")
        if v.notna().all() and np.isfinite(v).all() and (v >= 0).all() and v.sum() > 0:
            out[str(c)] = [round(float(x), 2) for x in v]
    return out


def as_geojson(z: gpd.GeoDataFrame, names: list[str]) -> dict:
    g = gpd.GeoDataFrame({"name": names}, geometry=z.geometry.values, crs=z.crs).to_crs(4326)
    return json.loads(g.to_json(drop_id=True))


@app.get("/api/cities")
def cities():
    return [{"id": k, **c.meta} for k, c in all_cities().items()]


@app.get("/api/cities/{city_id}/zones")
def example_zones(city_id: str):
    known = all_cities()  # the id is only ever used as a folder name once it is known
    p = (ROOT / "data" if city_id in CITIES else build.CITIES_DIR) / city_id / "zones.geojson" if city_id in known else None
    if not p or not p.exists():
        raise HTTPException(404, "This city has no example zones.")
    return FileResponse(p, media_type="application/geo+json")


@app.post("/api/zones")
def upload_zones(file: UploadFile = File(...)):
    data = file.file.read(MAX_UPLOAD + 1)
    if len(data) > MAX_UPLOAD:
        raise ZoneError("The file is larger than 25 MB. Simplify the boundaries and upload it again.")
    # The upload lives only for this request; the zones go back to the browser.
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        p = Path(tmp) / ("zones" + Path(file.filename or "").suffix.lower())
        p.write_bytes(data)
        z = clean_zones(read_upload(p))
    c = z.to_crs(4326).union_all().representative_point()
    city = next((k for k, v in all_cities().items() if v.meta["bounds"][0] <= c.x <= v.meta["bounds"][2]
                 and v.meta["bounds"][1] <= c.y <= v.meta["bounds"][3]), None)
    fields, field = name_fields(z)
    names = fields[field] if field else [f"Zone {i + 1}" for i in range(len(z))]
    return {"zones": as_geojson(z, names), "city": city, "fields": fields, "field": field, "numbers": number_fields(z)}


class EstimateIn(BaseModel):
    city: str
    zones: dict
    participation: float | None = Field(None, ge=0.05, le=0.8)
    jobs: dict[int, float] = Field(default_factory=dict)


@app.post("/api/estimate")
def run_estimate(q: EstimateIn):
    known = all_cities()
    if q.city not in known:
        raise HTTPException(404, "This city is not prepared yet.")
    if any(not 0 <= v <= 1e8 for v in q.jobs.values()):
        raise ZoneError("Job counts must be zero or more.")
    try:
        z = gpd.GeoDataFrame.from_features(q.zones["features"], crs=4326)
    except Exception:
        raise ZoneError("The zones could not be read. Draw or upload them again.")
    n_in = len(z)
    z = clean_zones(z)
    if len(z) != n_in:
        raise ZoneError("Some zones are not valid areas. Remove them and try again.")
    r = estimate(known[q.city], z, q.participation, q.jobs)
    # Written straight to JSON: FastAPI's own encoder takes many seconds on a large matrix.
    return Response(media_type="application/json", content=json.dumps({
        "n": n_in,
        "od": np.round(r["od"], 2).ravel().tolist(),
        "points": np.round(r["points"], 5).tolist(),
        "population": np.round(r["population"]).tolist(),
        "to_rest": np.round(r["to_rest"], 1).tolist(),
        "from_rest": np.round(r["from_rest"], 1).tolist(),
        **{k: r[k] for k in ("small", "total", "internal", "mean_km", "covered", "participation")},
    }, separators=(",", ":")))


# ---------- adding a city ----------
class PlanIn(BaseModel):
    zones: dict
    cell_km: float | None = Field(None, ge=0.3, le=10)  # None: the model runs on the zones themselves


class CityIn(PlanIn):
    name: str = Field(min_length=2, max_length=60)
    share: float = Field(ge=0.05, le=0.8)
    share_source: str = Field("", max_length=120)
    population: list[float] | None = None
    population_field: str = Field("", max_length=80)


def model_zones(q: PlanIn) -> gpd.GeoDataFrame:
    try:
        z = gpd.GeoDataFrame.from_features(q.zones["features"], crs=4326)
    except Exception:
        raise ZoneError("The area could not be read. Choose it again.")
    n = len(z)
    z = clean_zones(z)
    if q.cell_km:
        z = build.grid(z, q.cell_km)
    else:
        if len(z) != n:
            raise ZoneError("Some zones are not valid areas. Remove them and try again.")
        z = gpd.GeoDataFrame({"name": as_names(z["name"]) if "name" in z else [f"Zone {i + 1}" for i in range(n)]}, geometry=z.geometry.values, crs=z.crs)
        build.check_overlap(z)
    build.check(z)
    return z


@app.get("/api/places")
def find_place(q: str):
    return build.places(q)


@app.post("/api/build/plan")
def plan_city(q: PlanIn):
    """What the model would run on, before anyone commits to it."""
    z = model_zones(q)
    return {"n": len(z), "minutes": build.minutes(len(z)), "km2": round(float(build.km2_of(z).sum())), "zones": as_geojson(z, list(z["name"])) if q.cell_km else None}


@app.post("/api/build/rate")
def work_rate(q: PlanIn):
    try:
        z = clean_zones(gpd.GeoDataFrame.from_features(q.zones["features"], crs=4326))
    except ZoneError:
        raise
    except Exception:
        raise ZoneError("The area could not be read. Choose it again.")
    return build.rate(build.state_of(z))


@app.get("/api/build")
def city_queue():
    return {"missing": build.missing(), "jobs": build.jobs()}


@app.post("/api/build")
def add_city(q: CityIn):
    z = model_zones(q)
    if q.population and not q.cell_km:
        if len(q.population) != len(z) or not all(0 <= v <= 1e8 for v in q.population) or sum(q.population) <= 0:
            raise ZoneError("The population field does not match the zones. Choose another field.")
        z["population"] = q.population
        source = f"the uploaded file, field {q.population_field}"
    else:
        source = "WorldPop 2020"
    km = f"{q.cell_km:g}" if q.cell_km else None
    known = all_cities()
    return build.submit(z, {
        "name": " ".join(q.name.split()), "unit": f"{km} km grid" if km else "own zones", "kind": "grid" if km else "zones",
        "label": f"{len(z)} Grid cells, {km} km" if km else f"{len(z)} Model zones", "share": q.share, "share_source": q.share_source or "the setup of this city", "population_source": source,
    }, set(known), {c.meta["name"] for c in known.values()})


@app.delete("/api/build/{city_id}")
def remove_job(city_id: str, x_key: str = Header("")):
    build.drop(city_id, x_key)
    return {"ok": True}


@app.get("/healthz")
def health():
    return {"ok": bool(CITIES), "cities": list(all_cities())}


app.mount("/", StaticFiles(directory=ROOT / "web", html=True), name="web")
