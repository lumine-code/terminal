const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { FitAddon } = require("@xterm/addon-fit");
const { prepareTerminal, createElement, writeOutput } = require("../element-fixture");
const { wait } = require("../helpers");

describe("Terminal layout resize sessions", () => {
  let element, terminal, fit, resize, initial;

  beforeEach(async (t) => {
    await prepareTerminal(t);
    lumine.config.set("editor.softWrapDebounceInterval", 100);
    element = await createElement(t);
    terminal = element.terminal;
    element.style.cssText =
      "position:fixed;inset:0 auto auto 0;width:640px;height:340px;overflow:hidden";
    fit = new FitAddon();
    fit.activate(terminal);
    await window.waitForFrames(
      () => {
        const geometry = fit.proposeDimensions();
        return geometry?.cols === terminal.cols && geometry.rows === terminal.rows;
      },
      { description: "fit the terminal before starting a layout gesture" },
    );
    element.refitTerminal();
    initial = fit.proposeDimensions();
    assert.ok(initial.cols >= 32 && initial.rows >= 5, "a real terminal viewport is required");
    resize = t.mock.method(element.pty, "resize", () => {});
  });

  function begin(t, drag = false) {
    const session = drag
      ? lumine.workspace.beginLayoutDrag()
      : lumine.workspace.beginLayoutResize();
    t.after(() => session.dispose());
    return session;
  }

  async function move(width, height = 340) {
    element.style.width = width + "px";
    element.style.height = height + "px";
    await window.waitForFrames(() => element.div.main.clientWidth === width, {
      description: "resize the visible terminal box",
    });
    await new Promise(requestAnimationFrame);
  }

  it("preserves all scrollback on a paused drag that returns to the original width", async (t) => {
    terminal.options.scrollback = 1200;
    const count = 1200 + terminal.rows;
    const text = Array.from(
      { length: count },
      (_, i) => String(i).padStart(4, "0") + "x".repeat(initial.cols - 6),
    ).join("\r\n");
    await writeOutput(terminal, text);
    terminal.scrollToLine(120);
    terminal.select(0, 122, 4);
    await new Promise(requestAnimationFrame);
    const reflow = t.mock.method(terminal, "resize");
    const drag = begin(t, true);
    await move(330);
    await wait(160);
    assert.ok(fit.proposeDimensions().cols < initial.cols);
    await move(410);
    element.style.width = "640px";
    drag.dispose();
    await wait(160);
    assert.equal(reflow.mock.callCount(), 0);
    assert.equal(resize.mock.callCount(), 0);
    assert.equal(terminal.cols, initial.cols);
    assert.equal(terminal.buffer.normal.length, count);
    assert.equal(terminal.buffer.normal.getLine(0).translateToString(true).slice(0, 4), "0000");
    assert.equal(terminal.buffer.normal.viewportY, 120);
    assert.equal(terminal.getSelection(), "0122");
  });

  it("shows the selected tail of a large history on the first frame in both directions", async (t) => {
    terminal.options.scrollback = 9000;
    const suffix = "x".repeat(initial.cols - 14);
    await writeOutput(
      terminal,
      Array.from({ length: 5000 }, (_, i) => String(i).padStart(4, "0") + suffix).join("\r\n") +
        "\r\n",
    );
    terminal.scrollToLine(4500);
    terminal.select(0, 4502, 4);
    await new Promise(requestAnimationFrame);
    const current = () => {
      const buffer = terminal.buffer.active;
      return [
        terminal.cols,
        buffer.getLine(buffer.viewportY).translateToString(true).slice(0, 4),
        terminal.getSelection(),
      ];
    };
    const paints = [];
    terminal.onRender(() => paints.push(current()));
    for (const width of [380, 640, 365, 640]) {
      const drag = begin(t, true);
      element.style.width = width + "px";
      const { cols } = fit.proposeDimensions();
      paints.length = 0;
      drag.dispose();
      assert.deepEqual(paints, [[cols, "4500", "4502"]]);
      await new Promise(requestAnimationFrame);
      assert.deepEqual(current(), [cols, "4500", "4502"]);
    }
    assert.equal(resize.mock.callCount(), 4);
  });

  it("preserves a selection across the original boundary when a long line stays wrapped", async (t) => {
    terminal.options.scrollback = 6500;
    const cols = initial.cols;
    const line = (i) =>
      (
        String(i)
          .padStart(4, "0")
          .padEnd(cols - 3, "x") +
        "marker-" +
        i
      ).padEnd(19 * cols + 9, "y");
    await writeOutput(
      terminal,
      Array.from({ length: 300 }, (_, i) => line(i)).join("\r\n") + "\r\n",
    );
    assert.equal(terminal.buffer.active.length, 6001);
    terminal.scrollToLine(5600);
    terminal.select(cols - 3, 5600, 10);
    await new Promise(requestAnimationFrame);
    const current = () => {
      const b = terminal.buffer.active;
      return [
        terminal.cols,
        b.getLine(b.viewportY).translateToString(true).slice(0, 4),
        terminal.getSelection(),
      ];
    };
    assert.deepEqual(current(), [cols, "0280", "marker-280"]);
    const frames = [];
    terminal.onRender(() => frames.push(current()));
    for (const width of [330, 510, 640, 420, 640]) {
      const session = begin(t, true);
      element.style.width = width + "px";
      const target = fit.proposeDimensions();
      frames.length = 0;
      session.dispose();
      assert.deepEqual(frames, [[target.cols, "0280", "marker-280"]]);
      await new Promise(requestAnimationFrame);
      assert.deepEqual(current(), frames[0]);
    }
  });

  it("uses the last release width before the observer and paints it once across overlapping sessions", async (t) => {
    const drag = begin(t, true);
    const animation = begin(t);
    const calls = t.mock.method(terminal, "resize");
    await move(480);
    drag.dispose();
    await move(440);
    assert.equal(calls.mock.callCount(), 0);
    assert.equal(resize.mock.callCount(), 0);
    const frames = [];
    terminal.onRender(() => frames.push(terminal.cols));
    element.style.width = "390px";
    const final = fit.proposeDimensions();
    animation.dispose();
    assert.equal(terminal.cols, final.cols);
    assert.deepEqual(frames, [final.cols]);
    assert.deepEqual(globalThis.callArgs(resize), [[final.cols, final.rows]]);
    await wait(160);
    assert.equal(calls.mock.callCount(), 1);
    assert.equal(resize.mock.callCount(), 1);
  });

  it("measures a drag that ends before its first observer delivery", (t) => {
    const drag = begin(t, true);
    element.style.width = "410px";
    const final = fit.proposeDimensions();
    drag.dispose();
    assert.equal(terminal.cols, final.cols);
    assert.deepEqual(globalThis.callArgs(resize), [[final.cols, final.rows]]);
  });

  it("tracks rows while keeping columns and the shell steady", async (t) => {
    const drag = begin(t);
    await move(470, 220);
    const final = fit.proposeDimensions();
    assert.ok(final.rows < initial.rows);
    await window.waitForFrames(() => terminal.rows === final.rows, {
      description: "fit rows during the gesture",
    });
    assert.equal(terminal.cols, initial.cols);
    assert.equal(resize.mock.callCount(), 0);
    drag.dispose();
    assert.equal(terminal.cols, final.cols);
    assert.deepEqual(globalThis.callArgs(resize), [[final.cols, final.rows]]);
  });

  it("honors live wrapping when the debounce setting is zero", async (t) => {
    lumine.config.set("editor.softWrapDebounceInterval", 0);
    const drag = begin(t, true);
    for (const width of [490, 410, 510]) {
      await move(width);
      const target = fit.proposeDimensions();
      await window.waitForFrames(() => terminal.cols === target.cols, {
        description: "apply a live width",
      });
    }
    assert.equal(resize.mock.callCount(), 0);
    drag.dispose();
    assert.deepEqual(globalThis.callArgs(resize), [[terminal.cols, terminal.rows]]);
  });

  it("retires pending fits when hidden and refits the first visible frame", async (t) => {
    const drag = begin(t);
    await move(450);
    element.style.display = "none";
    await window.waitForFrames(() => terminal._core._renderService._isPaused, {
      description: "hide the active terminal",
    });
    drag.dispose();
    assert.equal(terminal.cols, initial.cols);
    assert.equal(resize.mock.callCount(), 0);
    element.style.display = "";
    await window.waitForFrames(() => terminal.cols === fit.proposeDimensions()?.cols, {
      description: "restore the terminal at the new width",
    });
    await window.waitForFrames(() => resize.mock.callCount() === 1, {
      description: "notify the restored shell",
    });
    assert.deepEqual(globalThis.callArgs(resize), [[terminal.cols, terminal.rows]]);
  });

  it("keeps the original wrap when a hidden terminal returns mid-drag", async (t) => {
    const drag = begin(t, true);
    const calls = t.mock.method(terminal, "resize");
    element.style.display = "none";
    await window.waitForFrames(() => terminal._core._renderService._isPaused, {
      description: "hide the terminal during the drag",
    });
    element.style.display = "";
    await move(370, 220);
    const target = fit.proposeDimensions();
    await window.waitForFrames(() => terminal.rows === target.rows, {
      description: "fit the restored height during the drag",
    });
    assert.equal(terminal.cols, initial.cols);
    assert.deepEqual(globalThis.callArgs(calls), [[initial.cols, target.rows]]);
    assert.equal(resize.mock.callCount(), 0);
    element.style.width = "640px";
    drag.dispose();
    assert.deepEqual(globalThis.callArgs(resize), [[initial.cols, target.rows]]);
  });

  for (const queued of [true, false]) {
    it(
      "keeps the old frame across a second resize while an erase is " +
        (queued ? "queued" : "visible in the buffer"),
      async (t) => {
        await writeOutput(terminal, "original");
        const change = (width) => {
          const drag = begin(t, true);
          element.style.width = width + "px";
          drag.dispose();
        };
        change(530);
        const old = terminal.cols;
        const frames = [];
        terminal.onRender(() =>
          frames.push([terminal.cols, terminal.buffer.active.getLine(0).translateToString(true)]),
        );
        element.pty.emitter.emit("data", "\x1b[2J\x1b[H");
        if (!queued) await writeOutput(terminal, "");
        change(430);
        await writeOutput(terminal, "");
        change(350);
        const final = fit.proposeDimensions();
        element.flushXtermRender();
        assert.equal(terminal.cols, old);
        assert.equal(resize.mock.callCount(), 1);
        assert.deepEqual(frames, []);
        element.pty.emitter.emit("data", "replacement");
        await window.waitForFrames(() => frames.length > 0, {
          description: "paint the completed redraw at the last width",
        });
        assert.deepEqual(frames[0], [final.cols, "replacement"]);
        assert.equal(resize.mock.callCount(), 2);
        assert.deepEqual(globalThis.callArgs(resize)[1], [final.cols, final.rows]);
      },
    );
  }

  it("keeps a scrolled selection when the shell clears the screen below it", async (t) => {
    await writeOutput(
      terminal,
      Array.from({ length: 240 }, (_, i) => "line " + i + "\r\n").join(""),
    );
    terminal.scrollToLine(80);
    terminal.select(0, 83, 7);
    const first = begin(t);
    element.style.width = "530px";
    first.dispose();
    element.pty.emitter.emit("data", "\x1b[2J\x1b[H");
    await writeOutput(terminal, "");
    const second = begin(t);
    element.style.width = "370px";
    const final = fit.proposeDimensions();
    second.dispose();
    assert.equal(terminal.cols, final.cols);
    assert.equal(resize.mock.callCount(), 2);
    assert.equal(terminal.buffer.active.viewportY, 80);
    assert.equal(terminal.getSelection(), "line 83");
    element.pty.emitter.emit("data", "new prompt");
    await writeOutput(terminal, "");
    assert.equal(terminal.buffer.active.viewportY, 80);
    assert.equal(terminal.getSelection(), "line 83");
  });

  it("finishes a second fit after an intentional clear with no replacement", async (t) => {
    await writeOutput(terminal, "original");
    const drag = begin(t);
    element.style.width = "530px";
    drag.dispose();
    element.pty.emitter.emit("data", "\x1b[2J\x1b[H");
    await writeOutput(terminal, "");
    const next = begin(t);
    element.style.width = "380px";
    next.dispose();
    const final = fit.proposeDimensions();
    assert.equal(resize.mock.callCount(), 1);
    await window.waitForFrames(
      () => terminal.cols === final.cols && resize.mock.callCount() === 2,
      {
        description: "let the bounded erase hold expire",
      },
    );
    assert.equal(terminal.buffer.active.getLine(0).translateToString(true), "");
  });

  it("resumes a renderer-only fit on the first complete frame without sending a PTY resize", async () => {
    await writeOutput(terminal, "\x1b[?2026h");
    element.div.terminal.style.width = "370px";
    const target = fit.proposeDimensions();
    assert.ok(target.cols < initial.cols);
    element.fitTerminal();
    assert.equal(terminal.cols, initial.cols);
    await writeOutput(terminal, "done\x1b[?2026l");
    await window.waitForFrames(() => terminal.cols === target.cols, {
      description: "fit the renderer after synchronized output",
    });
    assert.equal(resize.mock.callCount(), 0);
  });

  it("defers a masked dock resize until reveal and retires its listener on move", async (t) => {
    const dock = lumine.workspace.getBottomDock();
    const model = element.model;
    const pane = dock.getActivePane();
    let visible = true;
    let callback;
    const dispose = t.mock.fn();
    t.mock.method(dock, "isContentVisible", () => visible);
    t.mock.method(dock, "onDidChangeContentVisibility", (fn) => {
      callback = fn;
      return { dispose };
    });
    t.mock.method(pane, "getActiveItem", () => model);
    const previousPane = model.pane;
    t.after(() => {
      model.pane = previousPane;
    });
    model.moveToPane(pane);
    await writeOutput(terminal, "original");
    const service = terminal._core._renderService;
    const paints = [];
    terminal.onRender(() =>
      paints.push([terminal.cols, terminal.buffer.active.getLine(0).translateToString(true)]),
    );
    visible = false;
    callback(false);
    service._handleIntersectionChange({ isIntersecting: false });
    const drag = begin(t);
    element.div.terminal.style.width = "370px";
    const final = fit.proposeDimensions();
    drag.dispose();
    element.refitTerminal();
    assert.equal(resize.mock.callCount(), 0);
    assert.equal(terminal.cols, initial.cols);
    await writeOutput(terminal, "\rreturned");
    visible = true;
    callback(true);
    assert.deepEqual(paints.at(-1), [final.cols, "returned"]);
    assert.deepEqual(globalThis.callArgs(resize), [[final.cols, final.rows]]);
    model.moveToPane(lumine.workspace.getCenter().getActivePane());
    assert.equal(dispose.mock.callCount(), 1);
    element.div.terminal.style.width = "435px";
    callback(true);
    assert.equal(terminal.cols, final.cols);
  });

  it("keeps the previous canvas through a synchronized update and fits only the latest width", async (t) => {
    await writeOutput(terminal, "before");
    element.flushXtermRender();
    const frames = [];
    terminal.onRender(() => frames.push(terminal.buffer.active.getLine(0).translateToString(true)));
    const calls = t.mock.method(terminal, "resize");
    await writeOutput(terminal, "\x1b[?2026h\x1b[2J\x1b[H");
    for (const width of [470, 390]) {
      const session = begin(t);
      element.style.width = width + "px";
      session.dispose();
    }
    await new Promise(requestAnimationFrame);
    assert.equal(calls.mock.callCount(), 0);
    assert.equal(resize.mock.callCount(), 0);
    assert.equal(terminal.modes.synchronizedOutputMode, true);
    assert.deepEqual(frames, []);
    const final = fit.proposeDimensions();
    await writeOutput(terminal, "after\x1b[?2026l");
    await window.waitForFrames(() => frames.length > 0, {
      description: "show the finished synchronized screen",
    });
    assert.equal(frames[0], "after");
    assert.deepEqual(globalThis.callArgs(calls), [[final.cols, final.rows]]);
    assert.deepEqual(globalThis.callArgs(resize), [[final.cols, final.rows]]);
  });

  it("finishes a deferred fit when xterm times out an abandoned synchronized update", async (t) => {
    const session = begin(t);
    await writeOutput(terminal, "\x1b[?2026hwaiting");
    element.style.width = "430px";
    session.dispose();
    const final = fit.proposeDimensions();
    assert.equal(terminal.cols, initial.cols);
    await window.waitForFrames(() => terminal.cols === final.cols, {
      description: "release the xterm synchronization timeout",
    });
    assert.equal(terminal.modes.synchronizedOutputMode, false);
    assert.deepEqual(globalThis.callArgs(resize), [[final.cols, final.rows]]);
  });

  it("does not publish an older width if rendering triggers a newer fit", (t) => {
    const session = begin(t);
    const render = terminal.onRender(() => {
      render.dispose();
      element.style.width = "480px";
      element.refitTerminal();
    });
    element.style.width = "360px";
    session.dispose();
    const final = fit.proposeDimensions();
    assert.equal(terminal.cols, final.cols);
    assert.deepEqual(globalThis.callArgs(resize), [[final.cols, final.rows]]);
  });

  it("ignores a late release after teardown", async (t) => {
    const drag = begin(t);
    await move(360);
    element.destroy();
    drag.dispose();
    assert.equal(resize.mock.callCount(), 0);
  });
});
