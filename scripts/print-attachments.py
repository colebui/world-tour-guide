#!/usr/bin/env python3
"""Temporary, not for main: puts some pictures and notes from a test run into the log."""
import base64, json, pathlib, re, subprocess, sys

folder, wanted = pathlib.Path(sys.argv[1]), re.compile(sys.argv[2])
for test in json.loads((folder / "manifest.json").read_text()):
    for a in test["attachments"]:
        name, file = a["suggestedHumanReadableName"], folder / a["exportedFileName"]
        if not wanted.search(name): continue
        if file.suffix != ".png":
            print("NOTE", test["testIdentifier"], name, file.read_text(errors="replace"), sep="\n")
            continue
        small = folder / (file.stem + ".jpg")
        subprocess.run(["sips", "-Z", "1100", "-s", "format", "jpeg", "-s", "formatOptions", "55", str(file), "--out", str(small)],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        print(f"PICTURE {re.sub(r'_0_.*', '', name)}")
        text = base64.b64encode(small.read_bytes()).decode()
        for i in range(0, len(text), 2000): print(text[i:i + 2000])
        print("END")
