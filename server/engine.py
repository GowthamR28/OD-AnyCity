"""Turn a precomputed GlODGen base grid into an OD matrix for any set of zones.

Steps, for user zones Z and base cells B:
  1. W[z, b] = share of cell b's area that lies inside zone z.
  2. Scale base flows so all trips leaving a cell equal its workers. The model has
     no trips inside a cell and none are made up here.
  3. OD = W @ base @ W.T. Trips between cells that fall in one zone become that
     zone's internal trips.
  4. Optional known job counts: arrivals are re-balanced (iterative proportional
     fitting) to hit them, while every zone keeps its departures and the other
     zones share the remaining workers.
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import geopandas as gpd
import numpy as np
import shapely

MAX_ZONES = 1500


class ZoneError(ValueError):
    """A problem with the user's zones, worded for the user."""


@dataclass
class City:
    id: str
    meta: dict
    cells: gpd.GeoDataFrame  # projected, metres
    flows: np.ndarray        # raw model output, zero diagonal
    population: np.ndarray

    @classmethod
    def load(cls, folder: Path) -> "City":
        meta = json.loads((folder / "city.json").read_text(encoding="utf-8"))
        with np.load(folder / "base.npz") as d:
            flows, pop = d["flows"].astype(np.float64), d["population"].astype(np.float64)
            geoms = shapely.from_wkt(d["wkt"])
        cells = gpd.GeoDataFrame(geometry=list(geoms), crs=meta["crs"])
        if not len(cells) == len(pop) == flows.shape[0] == flows.shape[1]:
            raise ValueError(f"{folder}: base grid sizes disagree")
        return cls(folder.name, meta, cells, flows, pop)

    def base_trips(self, participation: float) -> np.ndarray:
        """Base OD between cells; each row sums to that cell's workers."""
        workers = self.population * participation
        out = self.flows.sum(1)
        between = np.divide(self.flows, out[:, None], out=np.zeros_like(self.flows), where=out[:, None] > 0)
        has_flow = out > 0
        trips = between * workers[:, None]
        # A populated cell for which the model gives no departures keeps its workers at home.
        np.fill_diagonal(trips, np.where(has_flow, 0, workers))
        return trips


def clean_zones(z: gpd.GeoDataFrame) -> gpd.GeoDataFrame:
    if z.empty:
        raise ZoneError("The file has no zones in it.")
    if z.crs is None:
        minx, miny, maxx, maxy = z.total_bounds
        if not (-180 <= minx <= maxx <= 180 and -90 <= miny <= maxy <= 90):
            raise ZoneError("The file does not say which coordinate system it uses. Save it as WGS 84 (EPSG:4326) and upload it again.")
        z = z.set_crs(4326)
    z = z[z.geometry.notna()].copy()
    z["geometry"] = shapely.make_valid(shapely.force_2d(z.geometry.values))
    z = z.explode(index_parts=False)
    z = z[z.geom_type.isin(["Polygon", "MultiPolygon"])]
    if z.empty:
        raise ZoneError("No polygons found. Zones must be areas, not points or lines.")
    z = z.dissolve(by=z.index, as_index=False) if z.index.has_duplicates else z.reset_index(drop=True)
    if len(z) > MAX_ZONES:
        raise ZoneError(f"The file has {len(z):,} zones. The limit is {MAX_ZONES:,}.")
    return z


def weights(city: City, zones: gpd.GeoDataFrame) -> tuple[np.ndarray, float]:
    """W[zone, cell] area shares, and the share of zone area with base data."""
    zg, cg = zones.to_crs(city.cells.crs).geometry.values, city.cells.geometry.values
    zi, ci = shapely.STRtree(cg).query(zg, predicate="intersects")
    area = shapely.area(shapely.intersection(np.asarray(zg)[zi], np.asarray(cg)[ci]))
    w = np.zeros((len(zg), len(cg)))
    np.add.at(w, (zi, ci), area)
    covered = w.sum() / max(shapely.area(np.asarray(zg)).sum(), 1e-9)
    w /= shapely.area(np.asarray(cg))[None, :]
    over = w.sum(0)
    if (over > 1.02).any():  # overlapping zones would count the same people twice
        w = np.where(over > 1, w / np.maximum(over, 1e-12), w)
    return w, float(min(covered, 1.0))


def balance(od: np.ndarray, arrivals: np.ndarray, iters: int = 200, tol: float = 1e-4) -> np.ndarray:
    """Fit `od` to `arrivals`, keeping row totals. Arrivals are rescaled to the row total."""
    rows = od.sum(1)
    if od.sum() <= 0:
        return od
    target = arrivals * rows.sum() / max(arrivals.sum(), 1e-12)
    m = od.copy()
    for _ in range(iters):
        c = m.sum(0)
        m *= np.divide(target, c, out=np.zeros_like(c), where=c > 0)
        r = m.sum(1)
        m *= np.divide(rows, r, out=np.zeros_like(r), where=r > 0)[:, None]
        if np.abs(m.sum(0) - target).sum() <= tol * max(target.sum(), 1):
            break
    return m


def estimate(city: City, zones: gpd.GeoDataFrame, participation: float | None = None,
             jobs: dict[int, float] | None = None) -> dict:
    participation = city.meta["participation"] if participation is None else participation
    w, covered = weights(city, zones)
    if w.sum() == 0:
        raise ZoneError(f"These zones are outside {city.meta['name']}. Choose the matching city or check the coordinates.")
    # One extra row and column stand for the rest of the city, so trips that leave
    # the user's zones are counted instead of dropped.
    we = np.vstack([w, np.clip(1 - w.sum(0), 0, 1)])
    full = we @ city.base_trips(participation) @ we.T
    n = len(w)

    if jobs:
        if any(not 0 <= k < n for k in jobs):
            raise ZoneError("A job count belongs to a zone that is not here.")
        target, known = full.sum(0), np.zeros(n + 1, dtype=bool)
        for k, v in jobs.items():
            if v > 0 and target[k] <= 0:
                raise ZoneError("A zone with a job count has no model data, so trips to it cannot be estimated.")
            target[k], known[k] = v, True
        left, modelled = full.sum() - target[known].sum(), target[~known].sum()
        if left < 0 or (left > 0 and modelled <= 0):
            raise ZoneError(f"The job counts add up to more or less than the {full.sum():,.0f} workers available. Change a count or the share of residents who work.")
        target[~known] *= left / modelled if modelled > 0 else 0
        full = balance(full, target)
    od, to_rest, from_rest = full[:n, :n], full[:n, n], full[n, :n]

    pts = gpd.GeoSeries(zones.to_crs(city.cells.crs).representative_point(), crs=city.cells.crs)
    xy = np.c_[pts.x, pts.y]
    dist = np.hypot(xy[:, None, 0] - xy[None, :, 0], xy[:, None, 1] - xy[None, :, 1]) / 1000
    ll = pts.to_crs(4326)
    internal = float(np.trace(od))
    between = od.copy()
    np.fill_diagonal(between, 0)
    if city.meta.get("kind") == "zones":  # the model ran on uneven zones: small means holding no whole one
        small = int((w.max(1) < .6).sum())
    else:
        small = int((zones.to_crs(city.cells.crs).area / city.cells.area.median() < 1.5).sum())
    return {
        "small": small, "od": od, "distance_km": dist, "points": np.c_[ll.x, ll.y],
        "to_rest": to_rest, "from_rest": from_rest,
        "population": w @ city.population, "covered": covered,
        "total": float(od.sum()), "internal": internal,
        "mean_km": float((between * dist).sum() / between.sum()) if between.sum() > 0 else 0.0,
        "participation": participation,
    }
