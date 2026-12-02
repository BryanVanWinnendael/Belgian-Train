#!/usr/bin/env python3
"""Convert an OpenStreetMap .osm.pbf extract into the Overpass JSON shape used by
scripts/build-rail-graph.ts.

Usage:
  python scripts/osm-pbf-to-rail-json.py data/belgium-latest.osm.pbf data/rail-belgium.json
  npm run rail-graph -- --in data/rail-belgium.json --out data/rail-graph.json --gtfs data/static.gtfs.zip

Only railway ways (rail/light_rail/subway/tram/narrow_gauge/monorail) are written, with their
node coordinates inlined. Service sidings/yards are kept so the rail-lines layer can draw them;
build-rail-graph filters them out of the routable graph.

Requires: python -m pip install osmium
"""
import argparse
import json

import osmium

RAIL_TYPES = {"rail", "light_rail", "subway", "tram", "narrow_gauge", "monorail"}


class RailWriter(osmium.SimpleHandler):
    def __init__(self, out):
        super().__init__()
        self.out = out
        self.first = True
        self.written = 0
        self.skipped_no_location = 0

    def way(self, way):
        tags = {tag.k: tag.v for tag in way.tags}
        if tags.get("railway") not in RAIL_TYPES:
            return
        if tags.get("abandoned") == "yes" or tags.get("disused") == "yes":
            return

        geometry = []
        for node in way.nodes:
            try:
                location = node.location
            except osmium.InvalidLocationError:
                self.skipped_no_location += 1
                continue
            if not location.valid():
                self.skipped_no_location += 1
                continue
            geometry.append({"lat": location.lat, "lon": location.lon})
        if len(geometry) < 2:
            return

        element = {"type": "way", "id": way.id, "tags": tags, "geometry": geometry}
        if not self.first:
            self.out.write(",")
        self.out.write(json.dumps(element, separators=(",", ":")))
        self.first = False
        self.written += 1


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("input", help="input .osm.pbf")
    parser.add_argument("output", help="output Overpass-style .json")
    args = parser.parse_args()

    with open(args.output, "w", encoding="utf-8") as out:
        out.write('{"elements":[')
        writer = RailWriter(out)
        writer.apply_file(args.input, locations=True)
        out.write("]}")

    print(
        f"wrote {writer.written} railway ways to {args.output} "
        f"({writer.skipped_no_location} nodes without location)"
    )


if __name__ == "__main__":
    main()
