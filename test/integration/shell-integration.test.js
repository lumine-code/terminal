const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Terminal } = require("@xterm/xterm");
const ShellIntegration = require("../../lib/shell-integration");
const TerminalRows = require("../../lib/terminal-rows");
const { activatePackage } = require("../helpers");
const { writeOutput } = require("../element-fixture");

const prompt = (exit = 0, text = "$ command") => `\x1b]133;A\x07${text}\x1b]133;D;${exit}\x07`;

describe("Shell prompt history", () => {
  let terminal, integration, host, rows;

  const bars = () => [...host.querySelectorAll(".terminal-command-decoration")];
  const failed = (bar) => bar.classList.contains("terminal-command-decoration--error");
  const write = (data) => writeOutput(terminal, data);

  beforeEach(async (t) => {
    await activatePackage();
    host = document.createElement("div");
    host.style.cssText = "position:fixed;top:0;left:0;width:440px;height:280px";
    globalThis.attachToDOM(host);
    terminal = new Terminal({ allowProposedApi: true, rows: 8, cols: 32, scrollback: 1000 });
    rows = new TerminalRows(terminal);
    integration = new ShellIntegration(terminal, rows);
    t.after(() => {
      integration.dispose();
      rows.dispose();
      terminal.dispose();
      host.remove();
    });
    terminal.open(host);
    await window.waitForFrames(() => host.querySelector(".xterm-screen").clientHeight > 0);
  });

  async function paint() {
    let painted = false;
    const subscription = terminal.onRender(() => (painted = true));
    try {
      terminal.refresh(0, terminal.rows - 1);
      await window.waitForFrames(() => painted, { description: "paint the terminal prompt rows" });
    } finally {
      subscription.dispose();
    }
  }

  it("reuses at most one bar per visible row while scrolling both ways", async (t) => {
    const decorate = t.mock.method(terminal, "registerDecoration");
    await write(Array.from({ length: 600 }, (_, i) => prompt(i % 2)).join("\r\n"));
    await paint();
    const initial = bars();
    assert.equal(initial.length, 8);
    const screen = host.querySelector(".xterm-screen").getBoundingClientRect();
    for (const top of [0, 113, 453, 1, 592]) {
      terminal.scrollToLine(top);
      await paint();
      assert.equal(terminal.buffer.active.viewportY, top);
      const current = bars();
      assert.equal(current.length, 8);
      for (const [row, bar] of current.entries()) {
        assert.ok(bar === initial[row], "scrolling should reuse the visible bars");
        assert.equal(failed(bar), Boolean((row + top) % 2));
        const rect = bar.getBoundingClientRect();
        assert.ok(Math.abs(rect.top - screen.top - (screen.height * row) / 8) < 0.1);
        assert.ok(Math.abs(rect.height - screen.height / 8) < 0.1);
        assert.equal(rect.width, 3);
      }
    }
    assert.equal(decorate.mock.callCount(), 0);
  });

  it("replaces a repeated prompt and drops superseded unfinished markers", async () => {
    await write("\x1b]133;A\x07".repeat(50) + prompt(1) + "\r" + prompt(0));
    await paint();
    assert.equal(terminal.markers.length, 0);
    assert.equal(bars().length, 1);
    assert.equal(failed(bars()[0]), false);
    await write("\x1b[2J");
    await paint();
    assert.equal(bars().length, 0);
    assert.equal(terminal.markers.length, 0);
  });

  it("navigates by current row after trimming and reflow, including an open prompt", async (t) => {
    terminal.options.scrollback = 32;
    await write((prompt(0, "extended command line") + "\r\nlog\r\n").repeat(36));
    await write("\x1b]133;A\x07$ ");
    await paint();
    assert.equal(terminal.markers.length, 0);
    for (const width of [32, 13, 30]) {
      terminal.resize(width, 8);
      await paint();
      const buffer = terminal.buffer.active;
      const lines = [];
      for (let i = 0; i < buffer.length; i++) {
        const text = buffer.getLine(i).translateToString(true);
        if (text.startsWith("extended") || text.startsWith("$")) lines.push(i);
      }
      const scroll = t.mock.method(terminal, "scrollToLine");
      const top = lines[2];
      terminal.scrollToLine(top);
      integration.scrollToPreviousCommand();
      assert.equal(terminal.buffer.active.viewportY, lines[1]);
      integration.scrollToNextCommand();
      assert.equal(terminal.buffer.active.viewportY, top);
      terminal.scrollToBottom();
      assert.equal(buffer.viewportY, buffer.baseY);
      integration.scrollToNextCommand();
      assert.equal(
        scroll.mock.calls.at(-1).arguments[0],
        lines.find((line) => line > buffer.baseY),
      );
      scroll.mock.restore();
      await paint();
      const lastRows = lines.filter((line) => line >= buffer.viewportY && line !== lines.at(-1));
      assert.deepEqual(
        bars().map((bar) => Math.round((parseFloat(bar.style.top) * 8) / 100)),
        lastRows.map((line) => line - buffer.viewportY),
      );
    }
    terminal.clear();
    await paint();
    assert.equal(bars().length, 0);
    assert.equal(terminal.markers.length, 0);
  });

  it("never revives a trimmed status on a recycled row or a superseded open prompt", async (t) => {
    terminal.options.scrollback = 12;
    await write((prompt(1) + "\r\n").repeat(18));
    await write("plain\r\n".repeat(60));
    await paint();
    assert.equal(bars().length, 0);
    const scroll = t.mock.method(terminal, "scrollToLine");
    integration.scrollToPreviousCommand();
    assert.equal(scroll.mock.callCount(), 0);
    await write("\x1b]133;A\x07old\r\n\x1b]133;A\x07new");
    await paint();
    integration.scrollToNextCommand();
    assert.equal(
      scroll.mock.calls.at(-1).arguments[0],
      terminal.buffer.active.baseY + terminal.buffer.active.cursorY,
    );
    assert.equal(bars().length, 0);
  });

  it("hides normal prompts in alternate mode and drops the old buffer on reset", async () => {
    await write((prompt(1) + "\r\n").repeat(18));
    await paint();
    const old = terminal._core.buffers.normal;
    await write("\x1b[?1049h" + prompt(0));
    await paint();
    assert.equal(bars().length, 0);
    assert.equal(terminal.markers.length, 0);
    await write("\x1b[?1049l");
    await paint();
    assert.ok(bars().length > 0 && bars().every(failed));
    await write("\x1bc" + prompt(0));
    await paint();
    assert.equal(Object.hasOwn(old.lines, "recycle"), false);
    assert.equal(bars().length, 1);
    assert.equal(failed(bars()[0]), false);
    const normal = terminal._core.buffers.normal;
    const unrelated = terminal.registerMarker();
    integration.dispose();
    rows.dispose();
    assert.equal(bars().length, 0);
    assert.equal(terminal.markers.length, 1);
    assert.equal(unrelated.isDisposed, false);
    assert.equal(Object.hasOwn(normal.lines, "recycle"), false);
    assert.equal(Object.hasOwn(normal, "clearMarkers"), false);
    assert.equal(Object.hasOwn(normal, "clearAllMarkers"), false);
  });
});
