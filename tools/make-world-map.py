#!/usr/bin/env python3
"""Render Natural Earth's 1:110m land outline into the day/night map mask.

Usage: python3 tools/make-world-map.py ne_110m_land.geojson OUT.png

Get ne_110m_land.geojson from https://github.com/nvkelso/natural-earth-vector
(geojson/). The output is an equirectangular 720x360 PNG, white with land as
alpha (grey+alpha PNG), so the shell can tint it with any colour through a Cairo mask. 720 px
is two pixels per degree: sharp on a 2x screen at the 360 px menu width.
"""
import json
import sys

from PIL import Image, ImageDraw

WIDTH, HEIGHT, SUPERSAMPLE = 720, 360, 4


def main(source, target):
    w, h = WIDTH * SUPERSAMPLE, HEIGHT * SUPERSAMPLE
    mask = Image.new('L', (w, h), 0)
    draw = ImageDraw.Draw(mask)
    with open(source) as f:
        features = json.load(f)['features']
    for feature in features:
        geometry = feature['geometry']
        polygons = (geometry['coordinates'] if geometry['type'] == 'MultiPolygon'
                    else [geometry['coordinates']])
        for polygon in polygons:
            for index, ring in enumerate(polygon):
                points = [((lon + 180) / 360 * w, (90 - lat) / 180 * h)
                          for lon, lat in ring]
                draw.polygon(points, fill=255 if index == 0 else 0)
    alpha = mask.resize((WIDTH, HEIGHT), Image.LANCZOS)
    # Grey plus alpha is half the size of RGBA, and Cairo loads either.
    image = Image.merge('LA', (Image.new('L', (WIDTH, HEIGHT), 255), alpha))
    image.save(target, optimize=True)


if __name__ == '__main__':
    main(*sys.argv[1:3])
