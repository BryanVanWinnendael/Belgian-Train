#!/usr/bin/env python3
"""Extract Overture buildings for a bounding box into a GeoJSON file.

Usage:
  python scripts/extract-overture-buildings.py --bbox 4.3,50.8,4.4,50.9 --out data/buildings.geojson
  python scripts/extract-overture-buildings.py --bbox 2.5,49.45,6.45,51.55 --out data/buildings-belgium.geojson

Requires: duckdb with httpfs + spatial extensions (auto-installed on first run).
The default height is 8 m when neither height nor num_floors is present; height_src is then 'estimated'.
"""
import argparse
import json
import duckdb

DEFAULT_RELEASE = "2026-11-18.0"
BELGIUM_BBOX = (2.5, 49.45, 6.45, 51.55)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--bbox", default=",".join(map(str, BELGIUM_BBOX)), help="minLon,minLat,maxLon,maxLat")
    parser.add_argument("--out", default="data/buildings.geojson")
    parser.add_argument("--release", default=DEFAULT_RELEASE)
    args = parser.parse_args()

    min_lon, min_lat, max_lon, max_lat = [float(x) for x in args.bbox.split(",")]

    con = duckdb.connect()
    con.execute("INSTALL httpfs; LOAD httpfs;")
    con.execute("INSTALL spatial; LOAD spatial;")

    q = """
    SELECT id, height, num_floors, min_height, ST_AsGeoJSON(geometry) AS geom
    FROM read_parquet('s3://overturemaps-us-west-2/release/{rel}/theme=buildings/type=building/*')
    WHERE bbox.xmin >= {min_lon} AND bbox.xmax <= {max_lon}
      AND bbox.ymin >= {min_lat} AND bbox.ymax <= {max_lat}
    """.format(rel=args.release, min_lon=min_lon, max_lon=max_lon, min_lat=min_lat, max_lat=max_lat)

    rows = con.execute(q).fetchall()
    features = []
    measured = 0
    for bid, height, floors, min_h, geom in rows:
        if height is not None and height == height:  # not NaN
            h = float(height)
            src = "overture"
            measured += 1
        elif floors is not None:
            h = float(floors) * 3.0
            src = "estimated"
        else:
            h = 8.0
            src = "estimated"
        mh = 0.0 if (min_h is None or min_h != min_h) else float(min_h)
        features.append({
            "type": "Feature",
            "geometry": json.loads(geom),
            "properties": {
                "id": bid,
                "height": h,
                "min_height": mh,
                "height_src": src,
            },
        })

    fc = {"type": "FeatureCollection", "features": features}
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(fc, f)
    print(f"wrote {len(features)} buildings to {args.out}; measured height: {measured} ({100.0*measured/max(1,len(features)):.1f}%)")


if __name__ == "__main__":
    main()
