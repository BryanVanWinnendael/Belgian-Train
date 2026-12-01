#!/usr/bin/env python3
"""Normalize an official building dataset into the project's building GeoJSON schema.

Usage (Flanders GRB 3D is in EPSG:31370 with absolute roof/ground elevations):
  python scripts/normalize-buildings.py --in grb3d.gml --out data/buildings-flanders.geojson \\
      --crs EPSG:31370 --height-field roof_z --ground-field ground_z --src grb3d

Usage (a dataset that already stores above-ground height):
  python scripts/normalize-buildings.py --in picc.geojson --out data/buildings-wallonia.geojson \\
      --height-field height --src picc

The output always uses WGS84 and the properties height, min_height, height_src.
"""
import argparse
import json
import math
import geopandas as gpd
import pandas as pd


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--in", dest="inp", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--crs", default=None, help="Source CRS, e.g. EPSG:31370. Auto-detected if omitted.")
    p.add_argument("--height-field", default=None)
    p.add_argument("--min-height-field", default=None)
    p.add_argument("--floors-field", default=None)
    p.add_argument("--ground-field", default=None, help="Absolute ground elevation field; height = roof - ground.")
    p.add_argument("--src", default="official")
    p.add_argument("--default-height", type=float, default=8.0)
    args = p.parse_args()

    gdf = gpd.read_file(args.inp)
    if args.crs:
        gdf = gdf.set_crs(args.crs, allow_override=True)
    if gdf.crs is None:
        gdf = gdf.set_crs("EPSG:4326")
    gdf = gdf.to_crs("EPSG:4326")

    def num(series_name):
        if series_name and series_name in gdf.columns:
            return pd.to_numeric(gdf[series_name], errors="coerce")
        return None

    roof = num(args.height_field)
    ground = num(args.ground_field)
    floors = num(args.floors_field)
    minh = num(args.min_height_field)

    heights = []
    srcs = []
    for i in range(len(gdf)):
        h = None
        if roof is not None and pd.notna(roof.iloc[i]):
            h = float(roof.iloc[i])
            if ground is not None and pd.notna(ground.iloc[i]):
                h = h - float(ground.iloc[i])
            src = args.src
        elif floors is not None and pd.notna(floors.iloc[i]):
            h = float(floors.iloc[i]) * 3.0
            src = "estimated"
        else:
            h = args.default_height
            src = "estimated"
        if h is None or (isinstance(h, float) and math.isnan(h)) or h <= 0:
            h = args.default_height
            src = "estimated"
        heights.append(float(h))
        srcs.append(src)

    gdf["height"] = heights
    gdf["min_height"] = [0.0 if (minh is None or pd.isna(minh.iloc[i])) else float(minh.iloc[i]) for i in range(len(gdf))]
    gdf["height_src"] = srcs

    out = gdf[["geometry", "height", "min_height", "height_src"]].copy()
    out.to_file(args.out, driver="GeoJSON")
    print(f"wrote {len(out)} buildings to {args.out}")


if __name__ == "__main__":
    main()
