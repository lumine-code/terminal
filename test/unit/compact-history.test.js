const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: wait } = require("node:timers/promises");
const { Terminal } = require("@xterm/xterm");
const { SearchAddon } = require("@xterm/addon-search");
const { compactText } = require("../../lib/compact-history");
const { bindSearchLines } = require("../../lib/search-lines");
const { resizeTerminal, cancelReflowCleanup } = require("../../lib/terminal-reflow");

const write = (t, text) => new Promise((resolve) => t.write(text, resolve));

async function setup(t, samples = [], count = 4208) {
  const terminal = new Terminal({ cols: 88, rows: 8, scrollback: 4200, allowProposedApi: true });
  t.after(() => {
    cancelReflowCleanup(terminal);
    terminal.dispose();
  });
  const text = Array.from({ length: count }, (_, i) => samples[i] ?? "row-" + i);
  await write(terminal, text.join("\r\n"));
  const { lines } = terminal._core.buffer;
  const anchor = lines.get(300);
  resizeTerminal(terminal, 42, 8);
  for (let n = 0; n < 200 && lines.get(4100)[compactText] === undefined; n++) await wait(20);
  assert.equal(lines.get(4100)[compactText], text[4100 - (lines.length - count)]);
  assert.ok(lines.get(300 + lines.length - count) === anchor, "the row token survives compaction");
  return { terminal, lines };
}

test("short rows can change width, translate and search without allocating trailing cells", async (t) => {
  const { terminal, lines } = await setup(t, ["Zażółć  ", "", "  hello"]);
  const addon = new SearchAddon();
  terminal.loadAddon(addon);
  bindSearchLines(terminal, addon);
  const engine = addon._engine;
  const saved = terminal.buffer.active.getLine(0);
  for (const cols of [88, 40, 52, 80]) {
    resizeTerminal(terminal, cols, 8);
    assert.equal(saved.length, cols);
    assert.equal(saved.translateToString(true), "Zażółć  ");
    assert.equal(saved.translateToString(true, 2, 5), "żół");
    assert.equal(lines.get(1)[compactText], "");
    assert.equal(terminal._core.buffer.translateBufferLineToString(2, true), "  hello");
    assert.equal(engine.find("absent", 0, 0), undefined);
    assert.equal(engine.findPreviousWithSelection("ROW-1300").row, 1300);
    assert.equal(
      engine._lineCache.translateBufferLineToStringWithWrap(0, false)[0],
      "Zażółć".padEnd(cols),
    );
    assert.equal(lines.get(0)[compactText], "Zażółć  ");
    assert.equal(lines.get(300)[compactText], "row-300");
  }
  assert.equal(saved.getCell(79).getWidth(), 1);
  assert.equal(saved.getCell(2).getChars(), "ż");
  assert.equal(lines.get(0)[compactText], undefined);
  assert.equal(lines.get(300)[compactText], "row-300");
});

test("keeps cell attributes, gaps, fullwidth glyphs and wrapped rows on the native path", async (t) => {
  const samples = [
    "\x1b[31mred\x1b[0m",
    "abc\x1b[42m\x1b[K\x1b[0m",
    "a\x1b[4Gb",
    "界",
    "e\u0301",
    "🐈",
    "x".repeat(48),
  ];
  const { terminal, lines } = await setup(t, samples, 4207);
  for (let i = 0; i < 8; i++) assert.equal(lines.get(i)[compactText], undefined, "row " + i);
  assert.equal(lines.get(7).isWrapped, true);
  resizeTerminal(terminal, 88, 8);
  assert.equal(terminal.buffer.active.getLine(0).getCell(0).getFgColor(), 1);
  assert.equal(terminal.buffer.active.getLine(1).getCell(41).getBgColor(), 2);
  assert.equal(terminal.buffer.active.getLine(2).getCell(1).getCode(), 0);
  assert.equal(lines.get(6).translateToString(true), samples[6]);
});

test("recycling and a native resize restore independent writable cells", async (t) => {
  const { terminal, lines } = await setup(t);
  const first = lines.get(0);
  const next = lines.get(1);
  assert.equal(first[compactText], "row-0");
  await write(terminal, "\r\n\x1b[32mnew\x1b[0m");
  assert.ok(lines.get(lines.length - 1) === first, "xterm recycled the first row");
  assert.equal(first[compactText], undefined);
  assert.equal(first.translateToString(true), "new");
  assert.equal(next[compactText], "row-1");
  terminal.resize(92, 11);
  assert.equal(next[compactText], undefined);
  assert.equal(next.translateToString(true), "row-1");
  assert.equal(next.getWidth(91), 1);
  assert.equal(
    terminal.buffer.active
      .getLine(lines.length - 1)
      .getCell(0)
      .getFgColor(),
    2,
  );
});

test("reflows a compact row across a narrower boundary and preserves trailing spaces", async (t) => {
  const { terminal, lines } = await setup(t, ["aąbc  ", "a bcd", "fine"]);
  const source = lines.get(0);
  assert.equal(source[compactText], "aąbc  ");
  resizeTerminal(terminal, 88, 8);
  assert.equal(source[compactText], "aąbc  ");
  // Keep the first group in the history when it splits.
  terminal.options.scrollback = 10000;
  resizeTerminal(terminal, 5, 8);
  assert.equal(lines.get(0).translateToString(true), "aąbc ");
  assert.equal(lines.get(1).translateToString(true), " ");
  assert.equal(lines.get(1).isWrapped, true);
  resizeTerminal(terminal, 88, 8);
  assert.equal(lines.get(0).translateToString(true), "aąbc  ");
  assert.equal(lines.get(1).translateToString(true), "a bcd");
  assert.equal(lines.get(2).translateToString(true), "fine");
});
