const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Terminal } = require("@xterm/xterm");
const { activatePackage } = require("../helpers");
const { writeOutput } = require("../element-fixture");
const {
  captureTerminalView,
  restoreTerminalView,
  releaseTerminalView,
} = require("../../lib/terminal-view-state");

describe("Terminal view reflow", () => {
  let terminal, buffer, viewport, selection, renderer;
  beforeEach(async (t) => {
    await activatePackage();
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0 auto auto 0;width:440px;height:260px";
    globalThis.attachToDOM(host);
    terminal = new Terminal({ allowProposedApi: true, rows: 8, cols: 32, scrollback: 1000 });
    t.after(() => {
      terminal.dispose();
      host.remove();
    });
    terminal.open(host);
    buffer = terminal.buffer.normal;
    viewport = terminal._core._viewport;
    selection = terminal._core._selectionService;
    renderer = terminal._core._renderService;
    await window.waitForFrames(() => host.querySelector(".xterm-screen").clientHeight > 0, {
      description: "measure the terminal screen",
    });
  });

  function resize(cols, rows = terminal.rows) {
    const state = captureTerminalView(terminal, cols);
    try {
      terminal.resize(cols, rows);
      restoreTerminalView(terminal, state);
    } finally {
      releaseTerminalView(state);
    }
  }

  async function fill(count = 80) {
    const lines = Array.from(
      { length: count },
      (_, i) => "row-" + String(i).padStart(3, "0") + "-abcdefghijklmnop",
    );
    await writeOutput(terminal, lines.join("\r\n") + "\r\n");
    await new Promise(requestAnimationFrame);
  }

  function topLine() {
    return buffer.getLine(buffer.viewportY).translateToString(true);
  }

  function checkScroll() {
    const top = viewport._scrollableElement.getScrollPosition().scrollTop;
    assert.equal(Math.round(top / renderer.dimensions.css.cell.height), buffer.viewportY);
  }

  it("uses the expanded range on the first frame and keeps a reversed selection in sync", async () => {
    await fill();
    terminal.scrollToLine(60);
    terminal.select(0, 63, 7);
    await new Promise(requestAnimationFrame);
    const model = selection._model;
    model.selectionStart = [7, 63];
    model.selectionEnd = [0, 63];
    model.selectionStartLength = 0;
    const paints = [];
    terminal.onRender(() => {
      const { start, end } = renderer._selectionState;
      paints.push([buffer.viewportY, start?.slice(), end?.slice()]);
    });
    for (const [cols, top, y] of [
      [13, 120, 126],
      [32, 60, 63],
    ]) {
      paints.length = 0;
      resize(cols);
      assert.equal(buffer.viewportY, top);
      checkScroll();
      assert.equal(terminal.getSelection(), "row-063");
      assert.ok(model.areSelectionValuesReversed());
      await window.waitForFrames(() => paints.length, { description: "draw the resized terminal" });
      assert.deepEqual(paints[0], [top, [0, y], [7, y]]);
      await new Promise(requestAnimationFrame);
      assert.equal(buffer.viewportY, top);
      checkScroll();
    }
  });

  it("keeps retained lines and discards a selection whose rows have been evicted", async () => {
    terminal.options.scrollback = 32;
    await fill();
    terminal.scrollToLine(28);
    terminal.select(0, 29, 7);
    const top = topLine().slice(0, 7);
    const selected = terminal.getSelection();
    resize(13);
    assert.equal(topLine().slice(0, 7), top);
    assert.equal(terminal.getSelection(), selected);
    checkScroll();
    resize(32);
    assert.equal(topLine().slice(0, 7), top);
    assert.equal(terminal.getSelection(), selected);
    terminal.scrollToLine(1);
    terminal.select(0, 2, 7);
    resize(6);
    assert.equal(buffer.viewportY, 0);
    assert.equal(terminal.hasSelection(), false);
    assert.equal(renderer._selectionState.start, undefined);
    checkScroll();
  });

  it("keeps a selection in the remaining suffix of a clipped logical line", async () => {
    terminal.options.scrollback = 12;
    await writeOutput(terminal, "x".repeat(32 * 16) + "chosen\r\nend");
    terminal.select(0, 16, 6);
    assert.equal(terminal.getSelection(), "chosen");
    resize(16);
    assert.equal(buffer.getLine(0).isWrapped, true);
    assert.equal(terminal.getSelection(), "chosen");
    assert.equal(terminal.getSelectionPosition().start.y, buffer.length - 2);
  });

  it("ignores padding before a wide glyph but preserves an explicit space", async () => {
    terminal.resize(10, 8);
    await writeOutput(terminal, "123456789界hello世X\r\n123456789 界hello世X\r\nend");
    terminal.select(2, 1, 5);
    assert.equal(terminal.getSelection(), "hello");
    resize(18);
    assert.equal(terminal.getSelection(), "hello");
    assert.equal(terminal.getSelectionPosition().start.x, 11);
    resize(10);
    assert.equal(terminal.getSelection(), "hello");
    terminal.select(2, 3, 5);
    assert.equal(terminal.getSelection(), "hello");
    resize(18);
    assert.equal(terminal.getSelection(), "hello");
    assert.equal(terminal.getSelectionPosition().start.x, 12);
  });

  it("preserves the end of a selection at the start of the next hard line", async () => {
    await fill();
    selection._model.selectionStart = [2, 3];
    selection._model.selectionEnd = [0, 4];
    const expected = terminal.getSelection();
    assert.ok(expected.endsWith("\n"));
    resize(12);
    assert.equal(terminal.getSelection(), expected);
    assert.deepEqual(terminal.getSelectionPosition().end, { x: 0, y: 8 });
  });

  it("does not walk a long wrapped line or register markers on a height-only resize", async (t) => {
    await writeOutput(terminal, "x".repeat(32 * 900) + "\r\nend");
    terminal.scrollToLine(710);
    terminal.select(1, 711, 10);
    const get = t.mock.method(buffer, "getLine");
    const marker = t.mock.method(terminal, "registerMarker");
    resize(32, 9);
    assert.equal(get.mock.callCount(), 0);
    assert.equal(marker.mock.callCount(), 0);
    assert.equal(buffer.viewportY, 710);
    assert.equal(terminal.getSelection(), "xxxxxxxxxx");
    checkScroll();
  });

  it("keeps select-all active and follows the bottom through a resize and new output", async () => {
    await fill();
    terminal.selectAll();
    resize(13, 10);
    assert.ok(selection._model.isSelectAllActive);
    assert.equal(buffer.viewportY, buffer.baseY);
    checkScroll();
    await writeOutput(terminal, "new tail");
    assert.ok(terminal.getSelection().includes("new tail"));
  });

  it("respects a selection changed by a scroll listener", async () => {
    await fill();
    terminal.scrollToLine(54);
    terminal.select(0, 55, 7);
    const listen = terminal.onScroll(() => {
      listen.dispose();
      terminal.select(0, 110, 3);
    });
    resize(13);
    assert.equal(terminal.getSelection(), "row");
  });

  it("respects a selection cleared by a scroll listener", async () => {
    await fill();
    terminal.scrollToLine(54);
    terminal.select(0, 55, 7);
    const listen = terminal.onScroll(() => {
      listen.dispose();
      terminal.clearSelection();
    });
    resize(13);
    assert.equal(terminal.hasSelection(), false);
  });

  it("restores the scrollback immediately even with smooth scrolling enabled", async () => {
    await fill();
    terminal.scrollToLine(50);
    terminal.options.smoothScrollDuration = 150;
    resize(13);
    assert.equal(buffer.viewportY, 100);
    checkScroll();
    await new Promise(requestAnimationFrame);
    assert.equal(buffer.viewportY, 100);
    assert.equal(topLine().slice(0, 7), "row-050");
    checkScroll();
  });

  it("never applies an old selection to a reset or alternate buffer", async () => {
    await fill();
    terminal.select(0, 10, 5);
    const state = captureTerminalView(terminal);
    try {
      await writeOutput(terminal, "\x1b[?1049hother");
      restoreTerminalView(terminal, state);
      assert.equal(terminal.hasSelection(), false);
      await writeOutput(terminal, "\x1b[?1049l\x1bcnew");
      restoreTerminalView(terminal, state);
      assert.equal(terminal.hasSelection(), false);
    } finally {
      releaseTerminalView(state);
    }
  });
});
