#!/usr/bin/env python3
"""Puts the words that were on screen when a screen test failed into the log, and what kept a frozen app busy.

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


def main_thread(report):
    """The app's main thread in a spindump: how deep, in how many samples, which function. Without the rare ones."""
    lines, is_app, is_main, most = [], False, False, 0
    for line in report.splitlines():
        if line.startswith("Process:"):
            is_app, is_main = "WorldGuide [" in line, False
        elif is_app and re.match(r"\s*Thread 0x", line):
            is_main = "main-thread" in line
        elif is_app and is_main and (frame := re.match(r"(\s*)\*?(\d+)\s+(.*)", line)):
            depth, samples, function = len(frame[1]) // 2, int(frame[2]), frame[3]
            most = max(most, samples)
            if samples * 20 >= most:
                function = re.sub(r"\s*\[0x[0-9a-f]+\].*", "", function)
                lines.append(f"{depth} {samples} {function[:300]}")
    return lines


for test in json.loads((folder / "manifest.json").read_text()):
    # Xcode keeps these only for a test that failed.
    trees = [a for a in test["attachments"] if a["suggestedHumanReadableName"].startswith("App UI hierarchy")]
    for tree in sorted(trees, key=lambda a: a.get("timestamp", 0))[-how_many:]:
        print(f"\n{test['testIdentifier']}: {tree['suggestedHumanReadableName']} ({tree.get('timestamp')})")
        for line in (folder / tree["exportedFileName"]).read_text(errors="replace").splitlines():
            if "label:" in line or "value:" in line or "identifier:" in line:
                print(re.sub(r" 0x[0-9a-f]+,", "", line)[:400])
    # When the app doesn't answer for 30 seconds, Xcode notes what every program was doing.
    for dump in [a for a in test["attachments"] if a["suggestedHumanReadableName"].startswith("Spindump")]:
        report = (folder / dump["exportedFileName"]).read_text(errors="replace")
        print(f"\n{test['testIdentifier']}: what the app's main thread was doing")
        print("\n".join(main_thread(report)[:600] or report.splitlines()[:200]))
