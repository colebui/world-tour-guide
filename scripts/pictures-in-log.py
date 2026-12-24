#!/usr/bin/env python3
"""Temporary, not for main: prints a run's pictures into its log, which can be read where files can't be downloaded.

Usage: pictures-in-log.py FOLDER. FOLDER is what `xcresulttool export attachments` filled.
"""
import base64, json, pathlib, re, subprocess, sys

folder = pathlib.Path(sys.argv[1])
for test in json.loads((folder / "manifest.json").read_text()):
    for a in test["attachments"]:
        file = folder / a["exportedFileName"]
        if file.suffix != ".png": continue
        small = folder / f"{file.stem}.jpg"
        subprocess.run(["sips", "--resampleWidth", "603", "-s", "format", "jpeg", "-s", "formatOptions", "60", str(file), "--out", str(small)],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        name = re.sub(r"_\d+_[0-9A-F-]{36}.*", "", a["suggestedHumanReadableName"])
        print("PICTURE", test["testIdentifier"], name, sep="|")
        text = base64.b64encode(small.read_bytes()).decode()
        for i in range(0, len(text), 4000): print(text[i:i + 4000])
        print("END")
