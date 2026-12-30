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

test("keeps xterm text and search offsets for plain, padded and complex cells", async (t) => {
  const { terminal, write, engine } = setup(t);
  const reference = new SearchAddon();
  terminal.loadAddon(reference);
  const native = reference._engine;
  const lines = [
    "  text  ",
    "\x1b[34mżółć Ω\x1b[0m",
    "a\x1b[6Gb",
    "x".repeat(19) + "界z",
    "e\u0301 é 🐈 z",
    "",
    "end",
  ];
  await write(lines.join("\r\n"));
  for (const cols of [20, 9, 26]) {
    terminal.resize(cols, terminal.rows);
    for (const e of [engine, native]) e._lineCache.initLinesCache();
    for (let row = 0; row < terminal.buffer.active.length; row++) {
      for (const trim of [false, true]) {
        const entry = engine._lineCache.translateBufferLineToStringWithWrap(row, trim);
        assert.deepEqual(entry, native._lineCache.translateBufferLineToStringWithWrap(row, trim));
        engine._lineCache.setLineInCache(row, entry);
      }
      for (const col of [0, 1, 6, cols, 2 * cols])
        assert.equal(
          engine._bufferColsToStringOffset(row, col),
          native._bufferColsToStringOffset(row, col),
        );
    }
    for (const term of ["  ", "ŻÓŁĆ", "Ω", "🐈", "界z", "z", "end", "absent"]) {
      assert.deepEqual(engine.find(term, 0, 0), native.find(term, 0, 0));
      assert.deepEqual(
        engine.findPreviousWithSelection(term),
        native.findPreviousWithSelection(term),
      );
    }
  }
});

test("a reverse miss does not allocate cell wrappers for simple rows", async (t) => {
  const { terminal, write, engine } = setup(t);
  await write("abcdefghij\r\n".repeat(1000));
  const line = terminal.buffer.active.getLine(0);
  const cells = t.mock.method(Object.getPrototypeOf(line), "getCell");
  assert.equal(engine.findPreviousWithSelection("absent"), undefined);
  assert.equal(cells.mock.callCount(), 0);
});
