#!/usr/bin/env python3
"""Temporary, not for main: puts notes, element trees and small pictures from a test run into the log."""
import base64, json, pathlib, re, subprocess, sys

folder = pathlib.Path(sys.argv[1])
wanted = re.compile(sys.argv[2] if len(sys.argv) > 2 else "")   # which pictures
for test in json.loads((folder / "manifest.json").read_text()):
    print("TEST", test["testIdentifier"])
    for a in sorted(test["attachments"], key=lambda a: a.get("timestamp", 0)):
        name, file = a["suggestedHumanReadableName"], folder / a["exportedFileName"]
        if name.startswith("NOTE"):
            print(a["timestamp"], file.read_text())
        elif name.startswith("TREE") or name.startswith("App UI hierarchy"):
            print(a["timestamp"], name)
            for line in file.read_text(errors="replace").splitlines():
                if ("label:" in line or "identifier:" in line) and "label-view" not in line:
                    print(re.sub(r" 0x[0-9a-f]+,|<AX.*", "", line)[:260])
        elif file.suffix == ".png":
            if not wanted.search(name): continue
            small = folder / (file.stem + ".jpg")
            subprocess.run(["sips", "-Z", "640", "-s", "format", "jpeg", "-s", "formatOptions", "45", str(file), "--out", str(small)],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            print(f"PICTURE {re.sub(r'_0_.*', '', name)}")
            text = base64.b64encode(small.read_bytes()).decode()
            for i in range(0, len(text), 2000): print(text[i:i + 2000])
            print("END")
        else:
            print(a["timestamp"], name)
