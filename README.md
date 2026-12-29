# OD-AnyCity

[![Tests](https://github.com/GowthamR28/OD-AnyCity/actions/workflows/tests.yml/badge.svg)](https://github.com/GowthamR28/OD-AnyCity/actions/workflows/tests.yml)

Commuting OD demand for any city in India, from satellite images and population, without a household survey.

![Modelled home to work trips in eight Indian cities, side by side](docs/cities.jpg)

[Watch the 30-second demo](docs/demo.mp4)

- **Any Indian city:** search for it, pick a grid size or upload your own zones, and press **Set up city**. Ahmedabad took 12 minutes at 2 km cells and Jaipur 35 minutes at 3 km cells on one laptop. Smaller cells take longer.
- **Eight cities included:** Ahmedabad, Bengaluru, Chennai, Coimbatore, Delhi, Jaipur, Kolkata and Mysuru open straight away, with no key and no model.
- **Your zones:** upload TAZs or wards (GeoJSON, KML, zipped shapefile or GeoPackage), or draw them.
- **Results:** animated desire lines, production and attraction in 2D and 3D, and the OD matrix, as CSV, GeoJSON or PNG.

The flows are modelled, not surveyed. Read [Limits](#limits) before using them in a study.

Flows come from [GlODGen](https://github.com/tsinghua-fib-lab/generate-od-pubtools). The slow model runs once per city, on a grid or on your own zones. Any other zones are then filled from that run, which takes well under a second for 198 zones and needs no GPU.

## Run it

```
pip install -r requirements.txt
uvicorn server.app:app --port 8000
```

Open http://localhost:8000. The basemap needs internet access (OpenFreeMap); everything else is served locally.

## Put it on a cloud VM

```
docker compose up -d --build
```

This listens on the VM's own port 8000 only. The tool has no login, so put a reverse proxy with HTTPS and access control in front before sharing it, and set its upload limit to 25 MB. Uploaded files are read, turned into zones and deleted within the same request. Zones used to set up a new city are kept, as part of that city.

## How an estimate is made

1. Each grid cell's trips are scaled so departures equal its workers (population x share of residents who work).
2. The model gives no trips inside a grid cell, and the tool adds none. Trips inside a zone are the model's trips between different cells of that zone, so they are missing for zones the size of one cell.
3. Cells are shared out to your zones by area. Trips to and from places outside your zones are counted separately.
4. If you enter known job counts, trips are re-balanced to match them. Every zone keeps its own workers, and the other zones share the remaining jobs.

## Limits

- GlODGen was trained on commuting in the United States. These results have not been checked against an Indian travel survey.
- Zones close to or below the grid size (1 km² in Bengaluru, 6.25 km² in Delhi) share cells with their neighbours, so trips between them are rough. The tool says when this applies.
- Only home to work travel is included.
- Results are only as good as the population data. Check it against census figures before adding a city (see below).

## Add a city

Press **+** beside the city name, then:

1. Search for a city or town in India, or upload a file. If OpenStreetMap has no city boundary, choose a distance from the centre.
2. Choose what the model runs on: a square grid with your own cell size (0.3 to 10 km), or your own zones (5 to 1,000 of them, not overlapping).
3. Check the share of residents who work. It starts from the Census 2011 urban figure for the state.
4. Press **Set up city**. It runs on the server, one city at a time, and takes from a few minutes to a few hours. The panel shows the stage, the percentage and the time left. The estimate improves after the first build, once the server knows its own speed. It resumes after a restart. Everyone using the server can open the finished city.

Population is WorldPop 2020, or a population field from your file when the model runs on your own zones.

**The server needs three things**, in `.env` or the environment. Without them, searching and previewing still work and the button says what is missing.

| Setting | What it is |
|---|---|
| `OD_MODEL_REPO` | Folder of the GlODGen repo with its checkpoints. Only read. |
| `ESRI_KEY` | Your Esri key for World Imagery Wayback. Ask Esri whether your licence allows this many tile downloads. |
| `OD_CITIES` | Optional. Where added cities are kept (default `cities/`). To remove a city, delete its folder and its folder in `cities/_jobs/`. |

It also needs `pip install -r requirements-model.txt`. For Docker, see the comments in `compose.yml`.

What leaves the server: the place name goes to OpenStreetMap's Nominatim, a rounded centre point of uploaded zones goes there too (to find the state), the area's extent goes to WorldPop, and tile numbers go to Esri.

### By hand

With an existing GlODGen run (its `cache/imgfeats_*.npy`):

```
python tools/run_model.py sample --repo REPO --regions grid.gpkg --features imgfeats.npy --pop wards.gpkg --work runs/city --seeds 0-9
python tools/run_model.py combine --repo REPO --work runs/city
python tools/prepare_city.py city --name City --od runs/city/od.npy --regions runs/city/regions.gpkg --participation 0.40 --source "Census 2011" --population-source "Census 2011" --zones wards.gpkg --zones-label "100 wards"
```

`sample` can be stopped and resumed. Then check the inputs with `tools/check_city.py`.

**Population:** the GHS 2025 raster puts almost nobody in south and east Bengaluru (0.22 correlation with census ward population). Bengaluru here uses Census 2011 ward population scaled to today instead.

## Tests

```
pip install -r requirements-dev.txt
python -m unittest discover -s tests -t .
```

```
node --test tests/classes.test.mjs
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Comparing a city with real travel survey data would help most.

## Licence and credits

The code is under the [MIT licence](LICENSE). Data and bundled libraries keep their own terms:

| What | Source | Terms |
|---|---|---|
| Commuting model | [GlODGen](https://github.com/tsinghua-fib-lab/generate-od-pubtools), Tsinghua FIB Lab. Not included; install it separately. | MIT |
| Bengaluru wards (`data/bengaluru`) | [DataMeet](https://github.com/datameet/Municipal_Spatial_Data) | CC BY-SA |
| Population of added cities | [WorldPop](https://www.worldpop.org) 2020 | CC BY 4.0 |
| City search, boundaries and basemap | © OpenStreetMap contributors, OpenMapTiles, [OpenFreeMap](https://openfreemap.org) | ODbL for the map data |
| Satellite images | Esri World Imagery Wayback. Not included; fetched with your own key. | Esri's terms |
| Share of residents who work | Census of India 2011 | |
| Map libraries (`web/vendor`) | MapLibre GL JS, Terra Draw | [LICENSE.txt](web/vendor/LICENSE.txt) |
| Anek Latin font (`web/fonts`) | Ek Type | [SIL OFL](web/fonts/OFL.txt) |
