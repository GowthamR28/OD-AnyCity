"""Run GlODGen for one base grid from cached image features and your own population.

    python tools/run_model.py sample  --repo REPO --regions grid.gpkg --features imgfeats.npy \
        --pop wards.gpkg --pop-col population --work runs/blr --seeds 0-9 [--threads 4]
    python tools/run_model.py combine --repo REPO --work runs/blr --out runs/blr

`sample` writes one file per seed and skips seeds that exist, so it can be stopped, resumed,
or split over several processes. `combine` averages them the way GlODGen's Generator.generate
does (average, undo the scaling, zero the diagonal, floor) and writes od.npy and regions.gpkg
for tools/prepare_city.py. REPO is only read; it needs generate_od/ and checkpoints/.
"""
import argparse
import os
import pickle
import sys
import time
from pathlib import Path

import geopandas as gpd
import numpy as np

ap = argparse.ArgumentParser()
ap.add_argument("step", choices=["sample", "combine"])
ap.add_argument("--repo", required=True, type=Path)
ap.add_argument("--work", required=True, type=Path)
ap.add_argument("--regions", type=Path)
ap.add_argument("--features", type=Path, help="N x 1024 RemoteCLIP features, same order as --regions")
ap.add_argument("--pop", type=Path, help="polygons with a population column, shared out by overlapping area; without it, --regions must have the column")
ap.add_argument("--pop-col", default="population")
ap.add_argument("--seeds", default="0-49")
ap.add_argument("--threads", type=int, default=0)
ap.add_argument("--out", type=Path)
a = ap.parse_args()

a.work.mkdir(parents=True, exist_ok=True)
if a.threads:  # must be set before torch loads
    os.environ["OMP_NUM_THREADS"] = str(a.threads)
sys.path.insert(0, str(a.repo.resolve()))  # the pickled scalers need generate_od too
CKPT = a.repo.resolve() / "checkpoints" / "models--loooffeeeey--DiffODSate"
with open(CKPT / "SateOD-datascalers.pkl", "rb") as f:
    scalers = pickle.load(f)


def population(zones, src):
    utm = zones.estimate_utm_crs()
    src = src[[a.pop_col, "geometry"]].to_crs(utm)
    src["geometry"] = src.geometry.buffer(0)
    src["_a"] = src.area
    z = zones[["geometry"]].to_crs(utm).reset_index(names="_z")
    ov = gpd.overlay(z, src, how="intersection", keep_geom_type=True)
    ov["_p"] = ov[a.pop_col].astype(float) * ov.area / ov["_a"]
    return ov.groupby("_z")["_p"].sum().reindex(range(len(z)), fill_value=0).values


if a.step == "combine":
    files = sorted(a.work.glob("sample_*.npy"))
    e = np.mean([np.load(f) for f in files], axis=0, dtype=np.float64)
    od = scalers["od"].inverse_transform(e.reshape(-1, 1)).reshape(e.shape)
    od = np.asarray(scalers["od_normer"].inverse_transform(od), dtype=np.float64)
    np.fill_diagonal(od, 0)
    od = np.floor(np.clip(od, 0, None))
    out = a.out or a.work
    np.save(out / "od.npy", od)
    print(f"{len(files)} samples, total flow {od.sum():,.0f}, pairs with flow {(od > 0).mean():.1%}")
    sys.exit()

import torch  # noqa: E402  (after the thread setting)

if a.threads:
    torch.set_num_threads(a.threads)
from generate_od.generator import Generator  # noqa: E402
from generate_od.model import CrossAttention, Diffusion  # noqa: E402


def light_cross_attention(self, x, c, rows=16):
    """CrossAttention.forward with the same result but without its N x N x 1220 tables (19 GB at 739 cells)."""
    q, k, v = self.q(x), self.k(c), self.v(c)
    if (c == c[:1]).all():  # equal keys give equal weights, so the weighted mean is the shared value
        return v[:1] + x
    scale = self.df ** 0.5
    out = [(torch.softmax(q[i:i + rows, None] * k[None] / scale, dim=1) * v[None]).sum(1) for i in range(0, len(q), rows)]
    return torch.cat(out) + x


if not os.environ.get("GLODGEN_ORIGINAL"):
    CrossAttention.forward = light_cross_attention

zones = gpd.read_file(a.regions)
zones["geometry"] = zones.geometry.buffer(0)
features = np.load(a.features)
assert len(features) == len(zones), f"{len(features)} feature rows for {len(zones)} regions"
pop = population(zones, gpd.read_file(a.pop)) if a.pop else zones[a.pop_col].values.astype(float)
print(f"{len(zones)} regions, population {pop.sum():,.0f}, {int((pop < 1).sum())} empty")
if not (a.work / "regions.gpkg").exists():
    zones[["geometry"]].assign(population=pop).to_file(a.work / "regions.gpkg", driver="GPKG")

# Same inputs as Generator._construct_inputs, without loading the vision model or downloading.
g = Generator.__new__(Generator)
g._generate_config()
g.od_model = Diffusion(g.config)
g.od_model.load_state_dict(torch.load(CKPT / "SateOD-diff.pkl", map_location="cpu"))
# Left in training mode like GlODGen: dropout is 0, and eval() makes PyTorch use a 17 GB attention path.
g.data_scalers, g.vision_model, g.model_name = scalers, None, None
g.load_area(zones)
area_km2 = zones.to_crs(zones.estimate_utm_crs()).area.values / 1e6
g._fetch_worldpop = lambda _: np.c_[pop, area_km2]
g._fetch_sateimgs = lambda _: None
sys.modules["generate_od.generator"].extract_imgfeats_RemoteCLIP = lambda *_: features

lo, _, hi = a.seeds.partition("-")
for seed in range(int(lo), int(hi or lo) + 1):
    f = a.work / f"sample_{seed:03d}.npy"
    if f.exists():
        continue
    t = time.time()
    torch.manual_seed(seed)
    with torch.no_grad():
        c = g._construct_inputs()
        (n, e), *_ = c
        _, e_hat = g.od_model.DDIM_sample_loop(n.shape, e.shape, c)
    tmp = f.with_suffix(".tmp.npy")
    np.save(tmp, e_hat.cpu().numpy().astype(np.float32))
    tmp.replace(f)
    print(f"seed {seed}: {time.time() - t:.0f} s", flush=True)
