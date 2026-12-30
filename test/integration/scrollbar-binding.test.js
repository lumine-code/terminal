const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Terminal } = require("@xterm/xterm");
const { bindTerminalScrollbar } = require("../../lib/scrollbar-binding");
const { bindTerminalWindow } = require("../../lib/window-binding");

describe("Terminal renderer scrollbar ownership", () => {
  let terminal, host, binding, styles, frame;
  const css = fs.readFileSync(path.join(__dirname, "../../styles/xterm.css"), "utf8");
  const renderer = () => terminal._core._viewport._scrollableElement;
  const write = (text) => new Promise((resolve) => terminal.write(text, resolve));
  const waitForNeeded = (needed) =>
    window.waitForFrames(() => renderer()._verticalScrollbar.isNeeded() === needed, {
      description: `the actual renderer overflow to become ${needed}`,
    });

  beforeEach(() => {
    styles = lumine.styles.addStyleSheet(css, { priority: 2000 });
    host = document.createElement("div");
    host.style.cssText = "position:absolute;left:-10000px;top:0;width:400px;height:200px";
    globalThis.attachToDOM(host);
    terminal = new Terminal({ rows: 8, cols: 40 });
    terminal.open(host);
    binding = bindTerminalScrollbar(terminal, host);
  });

  afterEach(() => {
    binding?.dispose();
    terminal?.dispose();
    host?.remove();
    frame?.remove();
    frame = null;
    styles?.dispose();
  });

  it("preserves styled ANSI underlines with overlines and strikethroughs", async (t) => {
    const overrides = lumine.styles.addStyleSheet(
      fs.readFileSync(path.join(__dirname, "../../styles/terminal.css"), "utf8"),
      { priority: 2001 },
    );
    t.after(() => overrides.dispose());
    host.classList.add("terminal__main");
    const styles = ["solid", "double", "wavy", "dotted", "dashed"];
    const combinations = [
      ["53", "underline overline"],
      ["9", "underline line-through"],
      ["53;9", "underline overline line-through"],
    ];
    const runs = combinations.map(([codes]) =>
      styles.map((_, i) => `\x1b[0;${codes};4:${i + 1}m${i}`).join(""),
    );
    await write(runs.join("") + "\x1b[0;53;9mZ\x1b[0m");
    await globalThis.conditionPromise(
      () => host.querySelector(".xterm-rows")?.textContent.includes("Z"),
      "paint the styled ANSI cells",
    );
    for (const [i, style] of styles.entries()) {
      const cells = host.querySelectorAll(`.xterm-rows .xterm-underline-${i + 1}`);
      assert.equal(cells.length, combinations.length);
      for (const [j, cell] of cells.entries()) {
        const computed = getComputedStyle(cell);
        assert.equal(computed.textDecorationLine, combinations[j][1]);
        assert.equal(computed.textDecorationStyle, style);
      }
    }
    const last = [...host.querySelectorAll(".xterm-rows .xterm-overline")].at(-1);
    assert.equal(last.textContent, "Z");
    assert.equal(getComputedStyle(last).textDecorationLine, "overline line-through");
  });

  it("keeps frozen presence until the resize settle window ends", async () => {
    await write("scrollback\r\n".repeat(30));
    await waitForNeeded(true);
    assert.equal(host.classList.contains("terminal--scrollbar-scrollable"), true);
    host.classList.add("terminal--resize-settling");
    terminal.clear();
    await waitForNeeded(false);
    assert.equal(binding.canScroll, false);
    assert.equal(host.classList.contains("terminal--scrollbar-scrollable"), true);
    host.classList.remove("terminal--resize-settling");
    binding.refresh();
    assert.equal(host.classList.contains("terminal--scrollbar-scrollable"), false);
  });

  it("retires overflow callbacks and the presentation class on disposal", async (t) => {
    binding.dispose();
    const changes = t.mock.fn();
    binding = bindTerminalScrollbar(terminal, host, changes);
    await write("scrollback\r\n".repeat(30));
    await waitForNeeded(true);
    assert.deepEqual(globalThis.callArgs(changes), [[true]]);
    binding.dispose();
    assert.equal(host.classList.contains("terminal--scrollbar-scrollable"), false);
    terminal.clear();
    await waitForNeeded(false);
    binding.refresh();
    assert.equal(changes.mock.callCount(), 1);
    assert.equal(binding.canScroll, false);
  });

  it("rebinds actual renderer state after adoption without reviving its hide timer", async (t) => {
    await write("scrollback\r\n".repeat(30));
    await waitForNeeded(true);
    const scrollable = renderer();
    frame = document.createElement("iframe");
    frame.style.cssText = "position:absolute;left:-10000px;top:0;width:500px;height:300px";
    globalThis.attachToDOM(frame);
    const targetDocument = frame.contentDocument;
    const style = targetDocument.createElement("style");
    style.textContent = css;
    targetDocument.head.appendChild(style);
    targetDocument.adoptNode(host);
    targetDocument.body.appendChild(host);
    bindTerminalWindow(terminal, host);
    binding.dispose();
    binding = bindTerminalScrollbar(terminal, host);
    assert.equal(renderer(), scrollable);
    assert.equal(scrollable._revealOnScroll, false);
    const hide = t.mock.method(scrollable._hideTimeout, "cancelAndSet");
    terminal.scrollToTop();
    terminal.clear();
    await waitForNeeded(false);
    assert.equal(host.classList.contains("terminal--scrollbar-scrollable"), false);
    assert.equal(hide.mock.callCount(), 0);
  });
});
