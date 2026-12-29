"""python -m unittest discover -s tests -t ."""
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

import geopandas as gpd
import numpy as np
from fastapi.testclient import TestClient
from shapely.geometry import Point, box

from server.app import CITIES, ROOT, app
from server.engine import City, ZoneError, balance, clean_zones, estimate

api = TestClient(app)


def toy():
    """Three 1 km cells in a row; the last has people but no modelled departures."""
    cells = gpd.GeoDataFrame(geometry=[box(500000 + i * 1000, 1430000, 501000 + i * 1000, 1431000) for i in range(3)], crs=32643)
    flows = np.array([[0, 30, 10], [5, 0, 15], [0, 0, 0]], float)
    return City("toy", {"name": "Toy", "participation": 0.5}, cells, flows, np.array([1000.0, 2000.0, 400.0]))


class Engine(unittest.TestCase):
    def test_base_zones_conserve_workers(self):
        c = toy()
        r = estimate(c, c.cells)
        np.testing.assert_allclose(r["od"].sum(1), [500, 1000, 200])
        np.testing.assert_allclose(r["od"][0], [0, 375, 125])
        self.assertAlmostEqual(r["od"][2, 2], 200)

    def test_merging_zones_moves_trips_inside(self):
        c = toy()
        z = gpd.GeoDataFrame(geometry=[box(500000, 1430000, 502000, 1431000), c.cells.geometry[2]], crs=32643)
        fine, r = estimate(c, c.cells)["od"], estimate(c, z)
        self.assertAlmostEqual(r["od"][0, 0], fine[:2, :2].sum())
        self.assertAlmostEqual(r["total"], fine.sum())

    def test_split_cells_share_by_area(self):
        c = toy()
        z = gpd.GeoDataFrame(geometry=[box(500000, 1430000, 500250, 1431000), box(500250, 1430000, 503000, 1431000)], crs=32643)
        self.assertAlmostEqual(estimate(c, z)["od"][0].sum(), 125)

    def test_overlapping_zones_do_not_double_count(self):
        c = toy()
        b = box(500000, 1430000, 503000, 1431000)
        r = estimate(c, gpd.GeoDataFrame(geometry=[b, b], crs=32643))
        self.assertAlmostEqual(r["total"], 1700)

    def test_job_correction_keeps_departures(self):
        base = estimate(toy(), toy().cells)
        want = base["od"][:, 2].sum() * 1.5
        r = estimate(toy(), toy().cells, jobs={2: want})
        np.testing.assert_allclose(r["od"].sum(1), base["od"].sum(1), rtol=1e-6)
        self.assertAlmostEqual(r["od"][:, 2].sum() / want, 1, places=3)

    def test_impossible_job_counts_are_refused(self):
        with self.assertRaises(ZoneError):
            estimate(toy(), toy().cells, jobs={2: 1e7})

    def test_known_jobs_are_hit_on_real_wards(self):
        c = City.load(ROOT / "data" / "bengaluru")
        z = gpd.read_file(ROOT / "data" / "bengaluru" / "zones.geojson")
        base = estimate(c, z)
        r = estimate(c, z, jobs={80: 400000, 10: 90000})
        got = r["od"].sum(0) + r["from_rest"]
        self.assertAlmostEqual(got[80] / 400000, 1, places=2)
        self.assertAlmostEqual(got[10] / 90000, 1, places=2)
        np.testing.assert_allclose(r["od"].sum(1) + r["to_rest"], base["od"].sum(1) + base["to_rest"], rtol=1e-6)

    def test_partial_zones_report_the_rest_of_the_city(self):
        c = toy()
        r = estimate(c, c.cells.iloc[:1])
        self.assertAlmostEqual(r["od"][0, 0], 0)
        self.assertAlmostEqual(r["to_rest"][0], 500)
        self.assertAlmostEqual(r["from_rest"][0], 250)

    def test_zones_near_the_grid_size_are_counted(self):
        c = toy()
        self.assertEqual(estimate(c, c.cells)["small"], 3)
        self.assertEqual(estimate(c, c.cells.dissolve())["small"], 0)

    def test_balance_hits_targets(self):
        rng = np.random.default_rng(1)
        m = rng.random((20, 20)) + 0.01
        t = rng.random(20) + 0.1
        out = balance(m, t)
        np.testing.assert_allclose(out.sum(0), t * m.sum() / t.sum(), rtol=1e-2)

    def test_real_cities(self):
        for cid, c in CITIES.items():
            z = clean_zones(gpd.read_file(f"data/{cid}/zones.geojson"))
            r = estimate(c, z)
            self.assertTrue(np.isfinite(r["od"]).all() and (r["od"] >= 0).all(), cid)
            self.assertLessEqual(r["total"], c.population.sum() * c.meta["participation"] * 1.001, cid)
            self.assertGreater(r["total"], c.population.sum() * c.meta["participation"] * 0.8, cid)


class Api(unittest.TestCase):
    def setUp(self):
        self.wards = api.get("/api/cities/bengaluru/zones").json()

    def up(self, name, data):
        return api.post("/api/zones", files={"file": (name, data)})

    def test_estimate(self):
        r = api.post("/api/estimate", json={"city": "bengaluru", "zones": self.wards})
        self.assertEqual(r.status_code, 200, r.text[:200])
        b = r.json()
        self.assertEqual(len(b["od"]), 198 * 198)
        self.assertAlmostEqual(sum(b["od"]), b["total"], delta=300)

    def test_every_upload_format(self):
        g = gpd.GeoDataFrame.from_features(self.wards["features"][:5], crs=4326)
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as t:
            t = Path(t)
            g.to_file(t / "a.gpkg", driver="GPKG")
            g.to_file(t / "a.kml", driver="KML")
            g.to_crs(32643).to_file(t / "a.shp")
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w") as f:
                for p in t.glob("a.*"):
                    if p.suffix in {".shp", ".shx", ".dbf", ".prj"}:
                        f.write(p, "folder/" + p.name)
            files = {"a.geojson": g.to_json().encode(), "a.gpkg": (t / "a.gpkg").read_bytes(),
                     "a.kml": (t / "a.kml").read_bytes(), "a.zip": buf.getvalue()}
        for name, data in files.items():
            with self.subTest(name):
                r = self.up(name, data)
                self.assertEqual(r.status_code, 200, r.text[:200])
                b = r.json()
                self.assertEqual((len(b["zones"]["features"]), b["city"]), (5, "bengaluru"))
                self.assertEqual(b["zones"]["features"][0]["properties"]["name"], g.name[0])

    def test_name_field_can_be_chosen(self):
        g = gpd.GeoDataFrame({"code": [7.0, 8.0], "TAZ": ["A", None], "blank": [None, None]}, geometry=[box(77.55, 12.95, 77.6, 13), box(77.6, 12.95, 77.65, 13)], crs=4326)
        r = api.post("/api/zones", files={"file": ("z.geojson", g.to_json().encode())}).json()
        self.assertEqual(r["field"], "TAZ")
        self.assertEqual(r["fields"]["code"], ["7", "8"])
        self.assertEqual(r["fields"]["TAZ"], ["A", "Zone 2"])
        self.assertNotIn("blank", r["fields"])
        self.assertEqual([f["properties"]["name"] for f in r["zones"]["features"]], ["A", "Zone 2"])

    def test_bad_uploads_explain_themselves(self):
        pts = gpd.GeoDataFrame(geometry=[Point(77.6, 12.9)], crs=4326).to_json().encode()
        for name, data, word in [("a.txt", b"x", "GeoJSON"), ("a.geojson", b"{oops", "QGIS"), ("a.zip", b"nope", "damaged"), ("a.geojson", pts, "polygons")]:
            with self.subTest(name + word):
                r = self.up(name, data)
                self.assertEqual(r.status_code, 422)
                self.assertIn(word, r.json()["detail"])

    def test_zones_elsewhere(self):
        far = json.loads(gpd.GeoDataFrame({"name": ["x"]}, geometry=[box(0, 0, 1, 1)], crs=4326).to_json())
        r = api.post("/api/estimate", json={"city": "bengaluru", "zones": far})
        self.assertEqual(r.status_code, 422)
        self.assertIn("outside", r.json()["detail"])


if __name__ == "__main__":
    unittest.main()
