// What a server starts with ("main" in package.json).
//
// A live server loads the whole backend from one file, lib/all.js, instead of 840 small ones one after
// the other. That makes a new server ready sooner: 0.58 s instead of 0.80 s with one processor and
// nothing in the disk cache (measured 2026-12-24). `npm run build` makes the file from lib/index.js.
// Deploying, the emulator and the tests use the normal files.

const { existsSync } = require("node:fs");
const { join } = require("node:path");

const allInOne = join(__dirname, "lib/all.js");
const { K_SERVICE, FUNCTIONS_EMULATOR, FUNCTIONS_CONTROL_API } = process.env;
const isLive = Boolean(K_SERVICE) && FUNCTIONS_EMULATOR !== "true" && FUNCTIONS_CONTROL_API !== "true";

module.exports = require(isLive && existsSync(allInOne) ? allInOne : "./lib/index.js");
