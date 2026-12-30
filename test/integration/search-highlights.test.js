const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Terminal } = require("@xterm/xterm");
const { SearchAddon } = require("@xterm/addon-search");
const { writeOutput } = require("../element-fixture");
const { activatePackage, wait } = require("../helpers");
const TerminalRows = require("../../lib/terminal-rows");
const { bindSearchLines } = require("../../lib/search-lines");
const { resumeTerminalView } = require("../../lib/window-binding");
const { bindSearchHighlights } = require("../../lib/search-highlights");

const decorations = {
  matchBackground: "#102030",
  matchBorder: "#abcdef",
  activeMatchBackground: "#403020",
  activeMatchBorder: "#765432",
  matchOverviewRuler: "#00000000",
  activeMatchColorOverviewRuler: "#00000000",
};

describe("Terminal search highlights", () => {
  let terminal, addon, rows, host, flush, results;

  const inactive = () =>
    [...terminal._core._decorationService.decorations].filter(
      (decoration) => decoration.options.backgroundColor === decorations.matchBackground,
    );
  const write = (text) => writeOutput(terminal, text);
  const search = (term) => addon.findNext(term, { decorations });

  beforeEach(async (t) => {
    await activatePackage();
    host = document.createElement("div");
    host.style.cssText = "position:fixed;top:0;left:0;width:440px;height:280px";
    globalThis.attachToDOM(host);
    terminal = new Terminal({ allowProposedApi: true, rows: 8, cols: 32, scrollback: 1600 });
    terminal.open(host);
    rows = new TerminalRows(terminal);
    addon = new SearchAddon();
    terminal.loadAddon(addon);
    bindSearchLines(terminal, addon);
    ({ flush } = bindSearchHighlights(terminal, addon, rows));
    addon.onDidChangeResults((event) => (results = event));
    t.after(() => {
      addon.dispose();
      rows.dispose();
      terminal.dispose();
      host.remove();
    });
    await window.waitForFrames(() => host.querySelector(".xterm-screen").clientHeight > 0);
  });

  it("keeps all results navigable but mounts only visible rows before each paint", async (t) => {
    await write("match word\r\n".repeat(900));
    const register = t.mock.method(terminal, "registerDecoration");
    assert.ok(search("match"));
    assert.deepEqual(results, { resultIndex: 0, resultCount: 900 });
    flush();
    assert.equal(register.mock.callCount(), terminal.rows + 1);
    assert.equal(terminal.markers.length, 0);
    for (const top of [177, 692, 691, 8, 0]) {
      terminal.scrollToLine(top);
      await Promise.resolve();
      const mounted = inactive();
      assert.deepEqual(
        mounted.map((item) => item.marker.line),
        Array.from({ length: 8 }, (_, i) => top + i),
      );
      await new Promise(requestAnimationFrame);
      const nodes = host.querySelectorAll(".xterm-find-result-decoration");
      assert.ok(nodes.length >= 8 && nodes.length <= 9);
      assert.ok(mounted.every((item) => item.element?.style.display === "block"));
      assert.ok(mounted.every((item) => item.element.style.outlineColor === "rgb(171, 205, 239)"));
    }
    addon.findPrevious("match", { decorations });
    assert.deepEqual(results, { resultIndex: 899, resultCount: 900 });
    assert.equal(terminal.getSelection(), "match");
    assert.equal(terminal.getSelectionPosition().start.y, 899);
    search("match");
    assert.equal(terminal.getSelectionPosition().start.y, 0);
  });

  it("draws the selected match beyond the highlight limit and releases it on wraparound", async () => {
    await write("found text\r\n".repeat(1200));
    search("found");
    flush();
    addon.findPrevious("found", { decorations });
    flush();
    assert.deepEqual(results, { resultIndex: -1, resultCount: 1000 });
    assert.equal(terminal.getSelectionPosition().start.y, 1199);
    const active = () =>
      [...terminal._core._decorationService.decorations].filter(
        (item) => item.options.backgroundColor === decorations.activeMatchBackground,
      );
    assert.deepEqual(
      active().map((item) => item.marker.line),
      [1199],
    );
    assert.equal(inactive().length, 0);
    search("found");
    flush();
    assert.deepEqual(
      active().map((item) => item.marker.line),
      [0],
    );
    assert.equal(inactive().length, 8);
  });

  it("shares anchors on a row and keeps the physical parts of a wrapped match", async () => {
    await write("hit hit " + ".".repeat(23) + "hit");
    assert.ok(search("hit"));
    flush();
    assert.deepEqual(
      inactive()
        .map((item) => [item.marker.line, item.options.x, item.options.width])
        .sort(),
      [
        [0, 0, 3],
        [0, 4, 3],
        [0, 31, 1],
        [1, 0, 2],
      ].sort(),
    );
    assert.equal(new Set(inactive().map((item) => item.marker)).size, 2);
    assert.equal(terminal.markers.length, 0);
    assert.equal(results.resultCount, 3);
  });

  it("keeps a wrapped match when reflow drops the beginning of its logical line", async () => {
    terminal.options.scrollback = 12;
    await write("x".repeat(32 * 16) + "chosen\r\nend");
    assert.ok(search("chosen"));
    flush();
    terminal.resize(16, 8);
    terminal.scrollToBottom();
    flush();
    assert.equal(terminal.buffer.normal.getLine(0).isWrapped, true);
    assert.deepEqual(
      inactive().map(({ marker, options }) => [marker.line, options.x, options.width]),
      [[terminal.buffer.normal.length - 2, 0, 6]],
    );
  });

  it("coalesces jumps and cancels queued work on replacement or close", async (t) => {
    await write("first second\r\n".repeat(100));
    search("first");
    flush();
    const register = t.mock.method(terminal, "registerDecoration");
    for (let i = 1; i < 80; i++) terminal.scrollToLine(i);
    await Promise.resolve();
    assert.equal(register.mock.callCount(), 8);
    terminal.scrollToLine(2);
    search("second");
    await Promise.resolve();
    assert.ok(inactive().every((item) => item.options.x === 6));
    terminal.scrollToLine(4);
    addon.clearDecorations();
    await Promise.resolve();
    assert.equal(terminal.markers.length, 0);
    assert.equal(inactive().length, 0);
  });

  it("does not restore old highlights on recycled lines, alternate buffers or reset", async () => {
    terminal.options.scrollback = 20;
    await write("match\r\n".repeat(23));
    search("match");
    flush();
    await write("\x1b[?1049h");
    flush();
    assert.equal(inactive().length, 0);
    await write("\x1b[?1049l");
    flush();
    assert.equal(inactive().length, terminal.rows);
    await write("plain\r\n".repeat(45));
    flush();
    assert.equal(inactive().length, 0);
    await write("\x1bcplain");
    flush();
    assert.equal(inactive().length, 0);
  });

  it("retires every decoration when navigating, clearing rows or changing the query", async () => {
    await write("find me again\r\n".repeat(90));
    search("find");
    flush();
    for (let i = 0; i < 35; i++) {
      search("find");
      flush();
      assert.equal(results.resultIndex, i + 1);
      assert.equal(inactive().length, 8);
      assert.ok(inactive().every((item) => item.marker.line >= 0));
    }
    search("again");
    flush();
    assert.equal(inactive().length, 8);
    assert.ok(inactive().every((item) => item.options.x === 8));
    terminal.scrollToBottom();
    flush();
    await write("\x1b[2J");
    flush();
    assert.equal(inactive().length, 0);
    addon.clearDecorations();
    assert.equal(terminal.markers.length, 0);
    assert.equal([...terminal._core._decorationService.decorations].length, 0);
  });

  it("removes a stale match before paint and leaves a new manual selection alone", async () => {
    await write("match old match");
    search("match");
    flush();
    await write("\rxxxxx old match");
    flush();
    assert.deepEqual(
      inactive().map((item) => item.options.x),
      [10],
    );
    assert.equal(terminal.getSelection(), "");
    terminal.select(6, 0, 3);
    await window.waitForFrames(() => results.resultCount === 1, {
      description: "rescan the updated progress row",
    });
    assert.equal(terminal.getSelection(), "old");
    assert.equal(results.resultIndex, -1);
    search("match");
    flush();
    assert.equal(terminal.getSelection(), "match");
    assert.equal(terminal.getSelectionPosition().start.x, 10);
  });

  it("removes both halves of a wrapped match when only its tail changes", async () => {
    await write(".".repeat(30) + "match");
    search("match");
    flush();
    assert.equal(inactive().length, 2);
    await write("\r---");
    flush();
    assert.equal(inactive().length, 0);
    assert.equal(terminal.hasSelection(), false);
  });

  it("does not reinstate the selection when a user types over a pending refresh", async () => {
    await write("match");
    search("match");
    flush();
    await write(" match");
    terminal.input("x");
    assert.equal(terminal.hasSelection(), false);
    await window.waitForFrames(() => results.resultCount === 2, {
      description: "update matches after user input",
    });
    assert.equal(terminal.hasSelection(), false);
    assert.equal(results.resultIndex, -1);
  });

  it("does no hidden search work and refreshes the first visible layout", async (t) => {
    await write("match then plain");
    search("match");
    flush();
    host.style.display = "none";
    const service = terminal._core._renderService;
    await window.waitForFrames(() => service._isPaused, {
      description: "pause the hidden search view",
    });
    const register = t.mock.method(terminal, "registerDecoration");
    const scan = t.mock.method(addon, "_highlightAllMatches");
    await write("\rplain then match");
    await wait(240);
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(register.mock.callCount(), 0);
    host.style.display = "";
    resumeTerminalView(terminal);
    flush();
    assert.equal(scan.mock.callCount(), 1);
    assert.deepEqual(
      inactive().map((item) => item.options.x),
      [11],
    );
    assert.equal(terminal.getSelection(), "match");
    assert.equal(terminal.getSelectionPosition().start.x, 11);
  });

  it("cancels the addon's pending update before it can erase a new selection", async (t) => {
    await write("match text");
    search("match");
    const previous = t.mock.method(addon, "findPrevious");
    await write(" more");
    assert.ok(addon._highlightTimeout.value);
    addon.clearDecorations();
    terminal.select(6, 0, 4);
    await wait(240);
    assert.equal(previous.mock.callCount(), 0);
    assert.equal(terminal.getSelection(), "text");
  });
});
