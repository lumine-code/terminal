"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

test("terminal utilities load independently of the editor settings", () => {
  const utils = require("../../lib/utils");
  assert.equal(require.cache[require.resolve("../../lib/config")], undefined);
  const { getDefaultShell } = require("../../lib/config");
  assert.equal(
    getDefaultShell(),
    utils.isWindows() ? process.env.COMSPEC || "cmd.exe" : process.env.SHELL || "/bin/sh",
  );
});
