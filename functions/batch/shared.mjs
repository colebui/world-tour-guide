// Small things that both scripts use.
import { renameSync, writeFileSync } from "node:fs";

/** Reads "--name value" and "--yes" from the command line. A name that isn't in `defaults` is an error. */
export function options(defaults) {
  const out = { ...defaults, yes: false };
  for (const words = process.argv.slice(2); words.length;) {
    const word = words.shift(), name = word.replace(/^--/, "");
    if (word === "--yes") out.yes = true;
    else if (word.startsWith("--") && name in defaults && words.length) out[name] = words.shift();
    else throw new Error(`I don't understand "${word}". There are: ${Object.keys(defaults).map((n) => `--${n}`).join(", ")} and --yes`);
  }
  for (const [name, value] of Object.entries(out)) if (value === null) throw new Error(`--${name} is missing.`);
  return out;
}

/** Writes a file in one step, so that a crash never leaves half of one. */
export function save(file, value) {
  writeFileSync(`${file}.part`, `${JSON.stringify(value, null, 1)}\n`);
  renameSync(`${file}.part`, file);
}
