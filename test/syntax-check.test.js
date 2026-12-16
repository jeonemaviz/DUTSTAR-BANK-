"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

for (const file of ["server.js", "app.js", "banking-backend.js"]) {
  test("JavaScript syntax: " + file, () => {
    const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr || result.stdout || (file + " failed syntax validation"));
  });
}
