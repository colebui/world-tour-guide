# Many guides at once

Writes guides ahead of time and saves them as files. Nothing goes into the live app.

1. `npm run build`, then `node batch/places.mjs --dir ~/world-guide-batch` makes the list of places (`cities.mjs` has the cities) and gets their Wikipedia articles. Free. It asks slowly, about ten times a minute.
2. `node batch/guides.mjs --dir ~/world-guide-batch` shows the plan. With `--yes` it starts and costs money.

3. `node batch/pictures.mjs --dir ~/world-guide-batch` adds photos from Wikimedia. Free, about an hour for 2,400 guides.

4. `node batch/import.mjs --dir ~/world-guide-batch --actor <admin id>` shows what it would hand to the live backend, and with `--yes` it does. The backend uses a guide when somebody is the first to open its place, and makes the narration then (`src/prepared.ts`).

On the Mac mini, the second step runs with the app's own key, without anyone seeing it:

    SCRIPT=batch/guides.mjs bash bench/emulator/run.sh "$PWD" world-guide-625a2 --dir "$HOME/world-guide-batch" --max-usd 20 --yes

Settings: `--text`, `--search` (web search for pop culture), `--model`, `--effort`, `--via` (batch, live or both), `--max-usd`, `--until` (hard stop), `--limit`. There is no audio, because recording thousands of guides that nobody may open would cost a lot.

What the first run showed (December 25, 2026, 2,398 guides): batches of 50 come back in about 3 minutes. A guide costs 6 cents in a batch, and its web search 2 cents more. After a restart the script guesses costs again until 20 guides are back, so leave $5 of room.

The list misses sights whose article has no coordinates (Champs-Élysées, Las Vegas Strip). Those have to be added by hand.
