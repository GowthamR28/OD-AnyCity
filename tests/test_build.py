"""Adding a city, and refusing uploads that are not what they say. No network and no model needed."""
import io
import json
import sqlite3
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

import geopandas as gpd
import numpy as np
from fastapi.testclient import TestClient
from shapely.geometry import Point, box

from server import build
from server.app import ROOT, app
from server.engine import City, ZoneError, estimate

api = TestClient(app)  # not used as a context manager, so the queue does not start
SECRET = (ROOT / "data" / "delhi" / "zones.geojson").as_posix()
VRT = f'<OGRVRTDataSource><OGRVRTLayer name="zones"><SrcDataSource>{SECRET}</SrcDataSource></OGRVRTLayer></OGRVRTDataSource>'.encode()


def send(name, data):
    return api.post("/api/zones", files={"file": (name, data)})


def zipped(**files):
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w") as f:
        for k, v in files.items():
            f.writestr(k.replace("__", "."), v)
    return b.getvalue()


def fc(*geoms, **cols):
    return {"type": "FeatureCollection", "features": [{"type": "Feature", "properties": {k: v[i] for k, v in cols.items()}, "geometry": g.__geo_interface__} for i, g in enumerate(geoms)]}


class Uploads(unittest.TestCase):
    def test_disguised_files_cannot_open_server_files(self):
        self.assertEqual(len(gpd.read_file(VRT.decode())), 27)  # the attack is real where nothing checks
        for name in ("a.kml", "a.geojson", "a.json", "a.gpkg"):
            r = send(name, VRT)
            self.assertEqual(r.status_code, 422, name)
            self.assertNotIn("Narela", r.text)
        for inner in ("a__kml", "a__geojson", "a__gpkg", "a__shp"):
            self.assertEqual(send("z.zip", zipped(**{inner: VRT})).status_code, 422, inner)

    def test_kml_tricks(self):
        for bad in (b"<!-- <kml> -->" + VRT, b'<?xml version="1.0"?><!DOCTYPE kml [<!ENTITY x "y">]><kml></kml>', b"<kml>" + VRT + b"</kml>"):
            self.assertEqual(send("a.kml", bad).status_code, 422)
        ring = "77.1,28.5 77.2,28.5 77.2,28.6 77.1,28.6 77.1,28.5"
        good = f'<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><name>A</name><Polygon><outerBoundaryIs><LinearRing><coordinates>{ring}</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark></Document></kml>'
        self.assertEqual(send("a.kml", good.encode()).status_code, 200)

    def test_geopackage_with_links_is_refused(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as t:
            p = Path(t) / "z.gpkg"
            gpd.GeoDataFrame({"name": ["A", "B"]}, geometry=[box(77.1, 28.5, 77.2, 28.6), box(77.2, 28.5, 77.3, 28.6)], crs=4326).to_file(p)
            self.assertEqual(send("z.gpkg", p.read_bytes()).status_code, 200)
            db = sqlite3.connect(p)
            db.execute("pragma writable_schema=1")
            db.execute("insert into sqlite_master values ('table','x','x',0,'CREATE VIRTUAL TABLE x USING VirtualOGR(''/etc/passwd'')')")
            db.commit(); db.close()
            self.assertEqual(send("z.gpkg", p.read_bytes()).status_code, 422)

    def test_projected_geojson_and_number_fields(self):
        z = fc(box(500000, 1430000, 501000, 1431000), box(501000, 1430000, 502000, 1431000), name=["A", "B"], pop=["1,200", "800"], note=["x", "2"])
        z["crs"] = {"type": "name", "properties": {"name": "urn:ogc:def:crs:EPSG::32643"}}
        r = send("z.geojson", json.dumps(z).encode()).json()
        self.assertEqual(r["numbers"], {"pop": [1200, 800]})
        self.assertAlmostEqual(r["zones"]["features"][0]["geometry"]["coordinates"][0][0][0], 75, places=1)

    def test_zip_paths_cannot_escape(self):
        self.assertEqual(send("z.zip", zipped(**{"../../evil__geojson": json.dumps(fc(box(77.1, 28.5, 77.2, 28.6)))})).status_code, 200)
        self.assertFalse((Path(tempfile.gettempdir()).parent / "evil.geojson").exists())

    def test_oversized_requests_are_refused(self):
        self.assertEqual(api.post("/api/estimate", content=b"x" * (27 * 1024 * 1024)).status_code, 413)
        self.assertEqual(api.post("/api/estimate", content=(b"x" * 1024 * 1024 for _ in range(30))).status_code, 413)


class Grid(unittest.TestCase):
    area = gpd.GeoDataFrame(geometry=[Point(500000, 1430000).buffer(5000)], crs=32643)

    def test_cells_cover_the_area_once(self):
        for km in (1, 1.7, 2.5):
            g = build.grid(self.area, km)
            self.assertAlmostEqual(g.area.sum() / self.area.area.sum(), 1, places=2)
            self.assertAlmostEqual(g.union_all().area, g.area.sum(), delta=1)
            self.assertGreaterEqual(g.area.min(), km ** 2 * 1e6 / 4 - 1)
            self.assertTrue(g.name.is_unique)
            self.assertTrue(g.geom_type.isin(["Polygon", "MultiPolygon"]).all())

    def test_limits_are_explained(self):
        plan = lambda km, *g: api.post("/api/build/plan", json={"zones": fc(*g), "cell_km": km})
        a = box(77.1, 28.5, 77.3, 28.7)
        self.assertEqual(plan(2, a).status_code, 200)
        for km, g, word in ((.3, a, "larger"), (10, box(77.1, 28.5, 77.15, 28.55), "smaller"), (2, box(1, 48, 1.2, 48.2), "India"), (8, box(76, 26, 78, 28), "limit")):
            r = plan(km, g)
            self.assertEqual(r.status_code, 422)
            self.assertIn(word, r.json()["detail"])

    def test_own_zones_must_not_overlap(self):
        g = [box(77.1 + i * .02, 28.5, 77.1 + (i + 1.5) * .02, 28.52) for i in range(6)]
        r = api.post("/api/build/plan", json={"zones": fc(*g)})
        self.assertIn("overlap", r.json()["detail"])


class Queue(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(t.cleanup)
        for k, v in {"CITIES_DIR": Path(t.name), "JOBS": Path(t.name) / "_jobs", "missing": lambda: None}.items():
            p = mock.patch.object(build, k, v); p.start(); self.addCleanup(p.stop)
        self.body = {"zones": fc(box(76.6, 12.25, 76.7, 12.35)), "cell_km": 2, "name": "Mysuru", "share": .3966}

    def test_time_left_moves_between_reports_and_never_overshoots(self):
        j = {"n": 100, "runs": 10}
        s = {"state": "running", "part": .2, "left": 800., "next": 80., "at": 1000.}
        seen = [build.progress(j, s, 0, 1000 + t) for t in (0, 40, 80, 500)]
        self.assertEqual([x["left"] for x in seen], [800, 760, 720, 720])  # a late run holds; it does not run on
        self.assertEqual([x["part"] for x in seen], [.2, .24, .28, .28])
        self.assertEqual(build.progress(j, s, 0, 900)["left"], 800)  # the clock was set back
        self.assertGreater(build.progress(j, {"state": "running", "part": 0}, 0, 0)["left"], 0)
        self.assertEqual(build.progress(j, {"state": "done", "part": 1}, 0, 0), {"state": "done", "part": 1})

    def test_the_second_city_waits_for_the_first(self):
        for name in ("Mysuru", "Hassan"):
            self.assertEqual(api.post("/api/build", json={**self.body, "name": name}).status_code, 200)
        a, b = api.get("/api/build").json()["jobs"]
        self.assertEqual((a["name"], a["wait"], b["wait"]), ("Mysuru", 0, a["left"]))

    def test_estimates_follow_this_server_s_speed(self):
        before = build.minutes(900)
        build.JOBS.mkdir(parents=True)
        build.write(build.JOBS / "pace.json", {"model": .1})
        self.assertLess(build.minutes(900), before / 3)
        self.assertEqual(api.get("/api/build").json()["jobs"], [])

    def test_only_the_owner_can_remove_a_job(self):
        r = api.post("/api/build", json=self.body).json()
        j = api.get("/api/build").json()["jobs"]
        self.assertEqual([(x["id"], x["state"]) for x in j], [("mysuru", "queued")])
        self.assertNotIn("key", j[0])
        self.assertEqual(api.delete("/api/build/mysuru", headers={"x-key": "guess"}).status_code, 422)
        self.assertNotEqual(api.delete("/api/build/%2e%2e", headers={"x-key": r["key"]}).status_code, 200)
        self.assertEqual(api.delete("/api/build/mysuru", headers={"x-key": r["key"]}).status_code, 200)
        self.assertEqual(api.get("/api/build").json()["jobs"], [])

    def test_same_name_and_full_queue(self):
        ids = [api.post("/api/build", json=self.body).json()["id"] for _ in range(3)]
        self.assertEqual(ids, ["mysuru", "mysuru-2-km-grid", "mysuru-2-km-grid-2"])
        for _ in range(2):
            api.post("/api/build", json=self.body)
        self.assertIn("waiting", api.post("/api/build", json=self.body).json()["detail"])

    def test_population_must_match_the_zones(self):
        z = [box(76.6 + i * .02, 12.25, 76.62 + i * .02, 12.27) for i in range(6)]
        ok = {**self.body, "zones": fc(*z, name=list("abcdef")), "cell_km": None, "population": [1, 2, 3, 4, 5, 6], "population_field": "pop"}
        self.assertEqual(api.post("/api/build", json={**ok, "population": [1, 2]}).status_code, 422)
        self.assertEqual(api.post("/api/build", json=ok).status_code, 200)
        g = gpd.read_file(build.JOBS / "mysuru" / "zones.gpkg")
        self.assertEqual(list(g.population), [1, 2, 3, 4, 5, 6])

    def test_unknown_state_uses_india_and_says_so(self):
        self.assertEqual(build.rate("Karnataka"), {"share": .3966, "source": "Census 2011, urban Karnataka"})
        self.assertEqual(build.rate("Mizoram")["source"], "Census 2011, urban India")


class OwnZones(unittest.TestCase):
    def test_uneven_model_zones_are_not_called_small(self):
        cells = gpd.GeoDataFrame(geometry=[box(500000, 1430000, 500500, 1430500), box(500500, 1430000, 504500, 1434000)], crs=32643)
        c = City("toy", {"name": "Toy", "participation": .5, "kind": "zones"}, cells, np.array([[0, 5.], [5, 0]]), np.array([100., 900.]))
        self.assertEqual(estimate(c, cells)["small"], 0)
        self.assertEqual(estimate(c, gpd.GeoDataFrame(geometry=[box(501000, 1430000, 502000, 1431000)], crs=32643))["small"], 1)
