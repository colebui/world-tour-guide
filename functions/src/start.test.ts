// A live server starts from one file (start.js). It has to be the same backend as the normal files.
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

/** Loads the backend in a process of its own and asks it one thing, without signing in. */
const LOOK = `
  const backend = require(process.argv[1]);
  const files = Object.keys(require.cache).length;
  const functions = Object.fromEntries(Object.entries(backend).map(([name, f]) => [name, f.__endpoint]));
  const server = require("express")().use(require("express").json()).use(backend.api).listen(0, async () => {
    const res = await fetch("http://127.0.0.1:" + server.address().port + "/mapPins", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"lat":1,"lng":1}',
    });
    process.stdout.write("\\n" + JSON.stringify({ files, functions, answer: [res.status, await res.json()] }));
    process.exit(0);
  });`;

function load(env: Record<string, string>) {
  const root = join(__dirname, "..");
  const out = execFileSync(process.execPath, ["-e", LOOK, root], {
    cwd: root,
    stdio: ["ignore", "pipe", "ignore"],
    // Nothing listens there, so the backend's first database call fails at once and is ignored.
    env: { PATH: process.env.PATH, GCLOUD_PROJECT: "demo-start", FIRESTORE_EMULATOR_HOST: "127.0.0.1:1", ...env },
  });
  return JSON.parse(out.toString().trim().split("\n").pop()!);
}

test("a live server gets the same functions and answers from one file", () => {
  const live = load({ K_SERVICE: "api" });
  const normal = load({});
  assert.ok(live.files < 10 && normal.files > 100, `${live.files} and ${normal.files} files`);
  assert.deepEqual(live.functions, normal.functions);
  assert.ok(live.functions.api.httpsTrigger);
  assert.equal(live.answer[0], 401);
  assert.deepEqual(live.answer, normal.answer);
  // Deploying reads the normal files, because the deploy tool looks for secrets in its own copy of the SDK.
  assert.ok(load({ K_SERVICE: "api", FUNCTIONS_CONTROL_API: "true" }).files > 100);
});

test("a deploy only needs the key for marking iPhones once the settings name it", () => {
  const needsKey = (env: Record<string, string>) =>
    load(env).functions.api.secretEnvironmentVariables.some(({ key }: { key: string }) => key === "DEVICECHECK_KEY");
  assert.deepEqual([needsKey({}), needsKey({ DEVICECHECK_KEY_ID: "ABC123DEFG" })], [false, true]);
});
