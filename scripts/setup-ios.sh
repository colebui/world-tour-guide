#!/usr/bin/env bash
# Puts the two files the iOS app needs but git ignores in place, from their templates. Existing
# files are left alone. Fill in the values afterwards.
set -euo pipefail
cd "$(dirname "$0")/../WorldGuide"

copy() {
  if [[ -e "$2" ]]; then echo "Kept   $2"; else cp "$1" "$2" && echo "Made   $2  (fill in your values)"; fi
}

copy Secrets.example.swift WorldGuide/Secrets.swift
copy GoogleService-Info.example.plist GoogleService-Info.plist
