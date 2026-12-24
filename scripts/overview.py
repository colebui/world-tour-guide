#!/usr/bin/env python3
"""Temporary, not for main: small pictures of the screens as notes on the run, which can be read without downloading it.

Usage: overview.py FOLDER REGEX SHEET. FOLDER is what `xcresulttool export attachments` filled.
"""
import base64, io, json, pathlib, re, sys
from PIL import Image, ImageDraw

folder, wanted, number = pathlib.Path(sys.argv[1]), re.compile(sys.argv[2]), int(sys.argv[3])
COLUMNS, WIDTH = 8, 220
LIMIT = 21 * 3_000   # a run shows 50 notes, and one holds 4,096 letters at most

pictures = {}
for test in json.loads((folder / "manifest.json").read_text()):
    for a in test["attachments"]:
        name = re.sub(r"_\d+_[0-9A-F-]{36}.*", "", a["suggestedHumanReadableName"])
        if a["exportedFileName"].endswith(".png") and wanted.match(name): pictures[name] = folder / a["exportedFileName"]
names = sorted(pictures)
print(len(names), "pictures:", ", ".join(names))

small = []
for name in names[(number - 1) * COLUMNS * 2:number * COLUMNS * 2]:
    image = Image.open(pictures[name]).convert("RGB")
    image = image.resize((WIDTH, round(image.height * WIDTH / image.width)), Image.LANCZOS)
    ImageDraw.Draw(image).text((4, 2), name[:2], fill="red")
    small.append(image)
height = max(i.height for i in small)
page = Image.new("RGB", (COLUMNS * (WIDTH + 6), -(-len(small) // COLUMNS) * (height + 6)), "white")
for n, image in enumerate(small): page.paste(image, (n % COLUMNS * (WIDTH + 6), n // COLUMNS * (height + 6)))
for quality in range(45, 5, -5):
    out = io.BytesIO()
    page.save(out, "AVIF", quality=quality, speed=4)
    if len(out.getvalue()) <= LIMIT: break
text = base64.b64encode(out.getvalue()).decode()
parts = [text[i:i + 4000] for i in range(0, len(text), 4000)]
print("sheet", number, page.size, "quality", quality, len(out.getvalue()), "bytes in", len(parts), "parts")
levels = ["notice"] * 10 + ["warning"] * 10 + ["error"] * 10   # ten of a kind in one step
for n, part in enumerate(parts): print(f"::{levels[n]} title=sheet {number} {n + 1:02}/{len(parts)}::{part}")
