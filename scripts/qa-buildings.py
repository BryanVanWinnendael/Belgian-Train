#!/usr/bin/env python3
"""Print landmark spot-checks for a buildings GeoJSON file."""
import argparse
import json
import math
import geopandas as gpd
from shapely.geometry import Point

LANDMARKS = [
    ("Atomium", 50.8949, 4.3415),
    ("Brussels-Central station", 50.8456, 4.3570),
    ("Antwerp-Central station", 51.2172, 4.4211),
    ("Ghent-Sint-Pieters station", 51.0359, 3.7107),
    ("Liege-Guillemins station", 50.6243, 5.5667),
    ("Tour & Taxis", 50.8622, 4.3497),
    ("Finance Tower Brussels", 50.8486, 4.3585),
    ("Rogier Tower", 50.8518, 4.3567),
    ("Madou Tower", 50.8489, 4.3732),
    ("Brussels South Tower", 50.8358, 4.3365),
    ("Antwerp Port House", 51.2290, 4.4070),
    ("Ghent University Hospital", 51.0250, 3.7250),
    ("Liege University", 50.6110, 5.5640),
    ("Charleroi station", 50.4093, 4.4350),
    ("Namur station", 50.4690, 4.8610),
    ("Bruges station", 51.1972, 3.2167),
    ("Leuven station", 50.8810, 4.7150),
    ("Mons station", 50.4540, 3.9520),
    ("Kortrijk station", 50.8270, 3.2560),
    ("Ostend station", 51.2300, 2.9180),
]


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--in", dest="inp", required=True)
    args = p.parse_args()
    gdf = gpd.read_file(args.inp)
    print("landmark spot-checks:")
    for name, lat, lon in LANDMARKS:
        pt = Point(lon, lat)
        gdf_m = gdf.to_crs("EPSG:3857")
        pt_m = gpd.GeoSeries([pt], crs="EPSG:4326").to_crs("EPSG:3857").iloc[0]
        idx = gdf_m.geometry.distance(pt_m).idxmin()
        row = gdf.loc[idx]
        print(f"  {name}: height={row.get('height')} src={row.get('height_src')} (nearest building)")


if __name__ == "__main__":
    main()