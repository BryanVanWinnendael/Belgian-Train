#!/usr/bin/env python3
"""Merge multiple building GeoJSON sources by priority, deduplicate, simplify, and QA.

Usage:
  python scripts/merge-buildings.py --inputs data/buildings-flanders.geojson data/buildings-wallonia.geojson data/buildings-brussels.geojson data/buildings.geojson \\
      --out data/buildings-merged.geojson --report data/buildings-qa.txt

Earlier inputs have higher priority. A building from a lower-priority source is dropped when
its centroid falls inside a higher-priority building.
"""
import argparse
import json
import math
from collections import Counter

import geopandas as gpd
import pandas as pd
from shapely.geometry import shape
from shapely.ops import unary_union

PRIORITY_DEFAULT = ["grb3d", "lidar", "urbis", "overture", "osm", "estimated"]


def src_rank(src: str) -> int:
    try:
        return PRIORITY_DEFAULT.index(src)
    except ValueError:
        return len(PRIORITY_DEFAULT)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--inputs", nargs="+", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--report", default=None)
    p.add_argument("--simplify", type=float, default=0.00001)
    args = p.parse_args()

    frames = []
    for path in args.inputs:
        gdf = gpd.read_file(path)
        if gdf.crs is None:
            gdf = gdf.set_crs("EPSG:4326")
        gdf = gdf.to_crs("EPSG:4326")
        if "height_src" not in gdf.columns:
            gdf["height_src"] = "unknown"
        if "min_height" not in gdf.columns:
            gdf["min_height"] = 0.0
        frames.append(gdf)

    # Sort sources by priority of their dominant height_src.
    def frame_rank(gdf):
        if len(gdf) == 0:
            return len(PRIORITY_DEFAULT)
        return src_rank(str(gdf["height_src"].mode().iloc[0]))
    frames.sort(key=frame_rank)

    kept_geoms = []
    kept_rows = []
    seen_tree = None
    from shapely.strtree import STRtree
    seen_list = []
    for gdf in frames:
        for _, row in gdf.iterrows():
            geom = row.geometry
            if geom is None or geom.is_empty:
                continue
            centroid = geom.centroid
            # check against kept geometries using STRtree
            if seen_list:
                tree = STRtree(seen_list)
                hits = tree.query(centroid)
                if any(seen_list[i].contains(centroid) for i in hits):
                    continue
            seen_list.append(geom)
            kept_geoms.append(geom)
            kept_rows.append(row)

    out = gpd.GeoDataFrame(kept_rows, geometry=kept_geoms, crs="EPSG:4326")
    if args.simplify and args.simplify > 0:
        out["geometry"] = out.geometry.simplify(args.simplify, preserve_topology=True)
    out = out[out.geometry.notnull() & ~out.geometry.is_empty]
    out = out[["geometry", "height", "min_height", "height_src"]]
    out.to_file(args.out, driver="GeoJSON")

    # QA report
    heights = pd.to_numeric(out["height"], errors="coerce")
    src_counts = Counter(out["height_src"].tolist())
    lines = []
    lines.append(f"buildings: {len(out)}")
    lines.append("by height_src:")
    for src, n in src_counts.items():
        lines.append(f"  {src}: {n}")
    lines.append(f"height min/median/max: {heights.min():.1f} / {heights.median():.1f} / {heights.max():.1f}")
    low = int((heights < 2).sum())
    high = int((heights > 300).sum())
    lines.append(f"flagged: height<2m={low}, height>300m={high}")
    report = "\n".join(lines) + "\n"
    if args.report:
        with open(args.report, "w", encoding="utf-8") as f:
            f.write(report)
    print(report)


if __name__ == "__main__":
    main()