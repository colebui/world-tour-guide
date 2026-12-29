#!/bin/bash
# bash run.sh <functions folder with node_modules and lib> <firebase project> <arguments...>
# Runs bench/claude.mjs. With SCRIPT=batch/guides.mjs it writes many guides, and with SCRIPT=bench/known-places.mjs it checks
# which places Google has for the ones from Wikipedia. Fails when the script fails.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"; functions="$(cd "$1" && pwd)"; project="$2"; shift 2
ln -sfn "$functions/node_modules" "$here/run/node_modules"
SCRIPT="${SCRIPT:-bench/claude.mjs}" node -e 'console.log(JSON.stringify({ script: process.env.SCRIPT, args: process.argv.slice(1) }))' -- "$@" > "$here/args.json"
cd "$here"
# This shell's own Claude login must not get in: the keys have to be the app's.
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL GOOGLE_API_KEY
${FIREBASE:-firebase} emulators:exec --only functions --config "$here/firebase.json" --project "$project" \
  "curl -sSN --max-time 3500 -X POST -H 'content-type: application/json' --data @'$here/args.json' http://127.0.0.1:5077/$project/us-central1/bench \
    | { while IFS= read -r line || [ -n \"\$line\" ]; do printf '%s\n' \"\$line\"; last=\$line; done; [ \"\$last\" = 'ended with 0' ]; }"
