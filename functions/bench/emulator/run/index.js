// Runs bench/claude.mjs (or batch/guides.mjs) inside the functions emulator. The emulator hands it the app's own key from
// Secret Manager, so nobody has to handle or see that key.
const { spawn } = require("node:child_process");
const { realpathSync } = require("node:fs");
const { join } = require("node:path");
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");

const SCRIPTS = ["bench/claude.mjs", "batch/guides.mjs", "bench/say-test.mjs"];
const key = defineSecret("ANTHROPIC_API_KEY");
const voice = defineSecret("OPENAI_API_KEY");
exports.bench = onRequest({ secrets: [key, voice], timeoutSeconds: 3600 }, (req, res) => {
  const functions = join(realpathSync(join(__dirname, "node_modules")), ".."); // the backend that node_modules belongs to
  const { PATH, HOME, HTTPS_PROXY, NODE_EXTRA_CA_CERTS } = process.env;
  const env = { PATH, HOME, ANTHROPIC_API_KEY: key.value(), OPENAI_API_KEY: voice.value() };
  if (HTTPS_PROXY) Object.assign(env, { HTTPS_PROXY, NODE_EXTRA_CA_CERTS });
  const child = spawn(process.execPath, [join(functions, SCRIPTS.includes(req.body.script) ? req.body.script : SCRIPTS[0]), ...req.body.args], { cwd: functions, env });
  res.setHeader("content-type", "text/plain; charset=utf-8");
  child.stdout.on("data", (text) => res.write(text));
  child.stderr.on("data", (text) => res.write(text));
  child.on("close", (code) => res.end(`\nended with ${code}\n`));
});
