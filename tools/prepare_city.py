"""Package a finished GlODGen run as a city the server can load.

    python tools/prepare_city.py bengaluru --name Bengaluru \
        --od bengaluru_739_od_pred.npy --regions bengaluru_739_regions_flows.gpkg \
        --participation 0.4376 --source "Census 2011 workers x 1.594 / GHS 2025 population" \
        [--zones wards.gpkg --zone-name name --zones-label "198 BBMP wards"]

Reads the inputs, writes data/<id>/city.json, base.npz and optionally zones.geojson.
"""
import argparse
import json
from pathlib import Path

import geopandas as gpd
import numpy as np
import shapely

ap = argparse.ArgumentParser()
ap.add_argument("id")
ap.add_argument("--name", required=True)
ap.add_argument("--od", required=True)
ap.add_argument("--regions", required=True, help="regions_flows.gpkg from the same run, with a population column")
ap.add_argument("--participation", type=float, required=True, help="workers / population")
ap.add_argument("--source", required=True, help="where the participation figure comes from")
ap.add_argument("--population-source", default="", help="where the population comes from, shown to users")
ap.add_argument("--zones")
ap.add_argument("--zone-name", default="name")
ap.add_argument("--zones-label", default="Example zones")
ap.add_argument("--kind", choices=["grid", "zones"], default="grid", help="what the model ran on")
ap.add_argument("--exact", action="store_true", help="keep zone boundaries as they are")
ap.add_argument("--out", default=str(Path(__file__).resolve().parent.parent / "data"))
a = ap.parse_args()

od, z = np.load(a.od), gpd.read_file(a.regions)
assert od.shape == (len(z), len(z)), f"matrix {od.shape} does not match {len(z)} regions"
assert np.isfinite(od).all() and (od >= 0).all(), "matrix has negative or missing values"
np.fill_diagonal(od, 0)
crs = z.estimate_utm_crs()
g = z.to_crs(crs)
out = Path(a.out) / a.id
out.mkdir(parents=True, exist_ok=True)
np.savez_compressed(out / "base.npz", flows=od.astype(np.float32), population=z.population.values.astype(np.float32),
                    wkt=np.array(shapely.to_wkt(g.geometry.values, rounding_precision=1), dtype=str))
meta = {"name": a.name, "crs": f"EPSG:{crs.to_epsg()}", "bounds": [round(float(v), 5) for v in z.to_crs(4326).total_bounds],
        "kind": a.kind, "cells": len(z), "cell_km2": round(float((g.area / 1e6).median()), 2), "population": round(float(z.population.sum())),
        "participation": a.participation, "participation_source": a.source, "population_source": a.population_source}
if a.zones:
    s = gpd.read_file(a.zones)
    s = gpd.GeoDataFrame({"name": s[a.zone_name].astype(str)}, geometry=s.geometry, crs=s.crs)
    if a.exact:
        s = s.to_crs(crs)
    else:
        s["geometry"] = shapely.coverage_simplify(s.to_crs(crs).geometry.values, 15)
    s.set_crs(crs, allow_override=True).to_crs(4326).to_file(out / "zones.geojson", driver="GeoJSON", COORDINATE_PRECISION=5)
    meta["example"] = a.zones_label
(out / "city.json").write_text(json.dumps(meta, indent=1), encoding="utf-8")
print(meta)
