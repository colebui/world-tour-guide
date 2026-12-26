# Many guides at once

Writes guides ahead of time and saves them as files. Nothing goes live until step 4 hands the texts to the backend.

1. `npm run build`, then `node batch/places.mjs --dir ~/world-guide-batch` makes the list of places (`cities.mjs` has the cities) and gets their Wikipedia articles. Free. It asks slowly, about ten times a minute.
2. `node batch/guides.mjs --dir ~/world-guide-batch` shows the plan. With `--yes` it starts and costs money.
3. `node batch/pictures.mjs --dir ~/world-guide-batch` adds photos from Wikimedia to the files. Free, about an hour for 2,400 guides. Step 4 doesn't need them: it sends only the texts, and the backend looks for photos itself when somebody opens the place.
4. `node batch/import.mjs --dir ~/world-guide-batch --actor <admin id>` shows what it would hand to the live backend, and with `--yes` it does. That needs the address of `adminApi` in `ADMIN_API_URL` and its key in `ADMIN_API_KEY`. The backend uses a guide when somebody is the first to open its place, and makes the narration then (`src/prepared.ts`). At the end it also hands in how many guides there are, for which cities, and what the batch cost, which the admin console shows. `--texts off` sends only that.

With `--yes`, the second step needs an Anthropic key in `ANTHROPIC_API_KEY`. On a computer that is signed in to the Firebase project, it can use the backend's own key instead, without anyone seeing it:

    SCRIPT=batch/guides.mjs bash bench/emulator/run.sh "$PWD" <firebase project> --dir "$HOME/world-guide-batch" --max-usd 20 --yes

Settings: `--text`, `--search` (web search for pop culture), `--model`, `--effort`, `--via` (batch, live or both), `--max-usd`, `--until` (hard stop), `--limit`. There is no audio, because recording thousands of guides that nobody may open would cost a lot.

What the first run showed (December 25, 2026, 2,398 guides): batches of 50 come back in about 3 minutes. A guide costs 6 cents in a batch, and its web search 2 cents more. After a restart the script guesses costs again until 20 guides are back, so leave $5 of room.

The list misses sights whose article has no coordinates (Champs-Élysées, Las Vegas Strip). Adding them by hand doesn't help, because the backend never uses a text about an article without coordinates (`src/prepared.ts`). Have their guides written with `POST /guides` instead ([how](../../docs/usage-and-audit.md#admin-api)).
