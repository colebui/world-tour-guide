// Runs bench/claude.mjs (or another of SCRIPTS) inside the functions emulator. The emulator hands it the app's own keys from
// Secret Manager, so nobody has to handle or see them.
const { spawn } = require("node:child_process");
const { realpathSync } = require("node:fs");
const { join } = require("node:path");
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");

const SCRIPTS = ["bench/claude.mjs", "batch/guides.mjs", "bench/known-places.mjs"];
const keys = ["ANTHROPIC_API_KEY", "GOOGLE_API_KEY"].map(defineSecret);
exports.bench = onRequest({ secrets: keys, timeoutSeconds: 3600 }, (req, res) => {
  const functions = join(realpathSync(join(__dirname, "node_modules")), ".."); // the backend that node_modules belongs to
  const { PATH, HOME, HTTPS_PROXY, NODE_EXTRA_CA_CERTS } = process.env;
  const env = { PATH, HOME, ...Object.fromEntries(keys.map((key) => [key.name, key.value()])) };
  if (HTTPS_PROXY) Object.assign(env, { HTTPS_PROXY, NODE_EXTRA_CA_CERTS });
  const child = spawn(process.execPath, [join(functions, SCRIPTS.includes(req.body.script) ? req.body.script : SCRIPTS[0]), ...req.body.args], { cwd: functions, env });
  res.setHeader("content-type", "text/plain; charset=utf-8");
  child.stdout.on("data", (text) => res.write(text));
  child.stderr.on("data", (text) => res.write(text));
  child.on("close", (code) => res.end(`\nended with ${code}\n`));
});
