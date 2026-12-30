const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Terminal } = require("@xterm/xterm");
const { SearchAddon } = require("@xterm/addon-search");
const { bindSearchLines } = require("../../lib/search-lines");

function setup(t, scrollback = 1200) {
  const terminal = new Terminal({ allowProposedApi: true, rows: 4, cols: 20, scrollback });
  t.after(() => terminal.dispose());
  const addon = new SearchAddon();
  terminal.loadAddon(addon);
  bindSearchLines(terminal, addon);
  const write = (text) => new Promise((resolve) => terminal.write(text, resolve));
  return { write, terminal, engine: addon._engine };
}

test("a forward miss searches each wrapped logical line just once", async (t) => {
  const { write, engine } = setup(t);
  await write("x".repeat(20000) + "\r\nneedle");
  const check = t.mock.method(engine, "_bufferColsToStringOffset");
  assert.equal(engine.find("missing", 0, 0), undefined);
  assert.equal(check.mock.callCount(), 2);
  assert.equal(engine.find("needle", 0, 0).row, 1000);
  assert.equal(check.mock.callCount(), 4);
});

test("a suffix miss still allows wraparound, case changes and an earlier match", async (t) => {
  const { write, engine } = setup(t);
  await write("x".repeat(18) + "NEEDLE" + "x".repeat(46));
  assert.equal(engine.find("needle", 2, 1), undefined);
  assert.equal(engine.find("needle", 0, 0, { caseSensitive: true }), undefined);
  assert.deepEqual(engine.find("needle", 0, 0), { row: 0, col: 18, size: 6, term: "needle" });
  assert.equal(engine.find("NEEDLE", 1, 0), undefined);
  assert.equal(engine.find("NEEDLE", 0, 0).col, 18);
});

test("search stays within the retained portion of a fully wrapped circular buffer", async (t) => {
  const { write, terminal, engine } = setup(t, 12);
  await write("x".repeat(200) + "head" + "x".repeat(312) + "tail");
  assert.ok(terminal.buffer.active.getLine(0).isWrapped);
  assert.equal(engine.find("missing", 0, 0), undefined);
  assert.equal(engine.find("head", 0, 0).row, 0);
  assert.equal(engine.find("tail", 0, 0).row, 15);
  assert.equal(engine.find("tailhead", 0, 0), undefined);
  assert.equal(engine.findPreviousWithSelection("head").row, 0);
});

test("a same-position overwrite invalidates both cached text and misses", async (t) => {
  const { write, engine } = setup(t);
  await write("x".repeat(35));
  assert.equal(engine.find("needle", 0, 0), undefined);
  await write("\rneedle" + "x".repeat(9));
  assert.equal(engine.find("needle", 0, 0).row, 1);
});
