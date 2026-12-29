"""Sanity-check a prepared city before anyone uses it.

    python tools/check_city.py bengaluru --wards wards.gpkg --census-col pop2011 \
        --places "Whitefield=77.7500,12.9698;MG Road=77.6070,12.9750"

Prints how zone population compares with a census column, mean trip length, and how
each place's arrivals rank among grid cells (100 = busiest). None of this proves the
flows are right; it only catches inputs that are clearly wrong.
"""
import argparse
import sys
from pathlib import Path

import geopandas as gpd
import numpy as np
from shapely.geometry import Point

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from server.engine import City, estimate, weights  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("id")
ap.add_argument("--wards")
ap.add_argument("--census-col", default="pop2011")
ap.add_argument("--places", default="")
a = ap.parse_args()

c = City.load(ROOT / "data" / a.id)
if a.wards:
    w = gpd.read_file(a.wards)
    pop = weights(c, w)[0] @ c.population
    r = np.corrcoef(pop, w[a.census_col])[0, 1]
    print(f"population against {a.census_col}: correlation {r:.2f}{'' if r > 0.8 else '  <- too low, check the population input'}")
    e = estimate(c, w)
    print(f"{len(w)} zones: {e['total']:,.0f} commuters, {e['internal'] / e['total']:.0%} inside their zone, mean {e['mean_km']:.1f} km")

arrive = c.flows.sum(0)
near = c.cells.geometry.centroid
for item in filter(None, a.places.split(";")):
    name, xy = item.split("=")
    p = gpd.GeoSeries([Point(*map(float, xy.split(",")))], crs=4326).to_crs(c.cells.crs).iloc[0]
    ring = np.flatnonzero(near.distance(p).values < 1500)  # the cells around the place
    if not len(ring):
        print(f"{name}: outside the modelled area")
        continue
    rank = (arrive < arrive[ring].max()).mean() * 100
    print(f"{name}: arrivals rank {rank:.0f}, population within 1.5 km {c.population[ring].sum():,.0f}")
