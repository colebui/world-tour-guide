#!/usr/bin/env python3
"""Puts the words that were on screen when a screen test failed into the log.

Usage: what-was-on-screen.py FOLDER [HOW_MANY]
FOLDER is what `xcresulttool export attachments` filled. HOW_MANY moments before the failure, 1 by default.
The pictures themselves are in the run's "screens" file.
"""
import json
import pathlib
import re
import sys

folder = pathlib.Path(sys.argv[1])
how_many = int(sys.argv[2]) if len(sys.argv) > 2 else 1

for test in json.loads((folder / "manifest.json").read_text()):
    # Xcode keeps these only for a test that failed.
    trees = [a for a in test["attachments"] if a["suggestedHumanReadableName"].startswith("App UI hierarchy")]
    for tree in sorted(trees, key=lambda a: a.get("timestamp", 0))[-how_many:]:
        print(f"\n{test['testIdentifier']}: {tree['suggestedHumanReadableName']} ({tree.get('timestamp')})")
        for line in (folder / tree["exportedFileName"]).read_text(errors="replace").splitlines():
            if "label:" in line or "value:" in line or "identifier:" in line:
                print(re.sub(r" 0x[0-9a-f]+,", "", line)[:400])
