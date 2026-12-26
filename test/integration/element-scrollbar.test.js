const { describe, beforeEach, it } = require("node:test");
const { wait } = require("../helpers");
const { prepareTerminal, createElement, writeOutput } = require("../element-fixture");
const assert = require("node:assert/strict");

describe("TerminalElement scrollbar", () => {
  let element;
  beforeEach(async (t) => {
    await prepareTerminal(t);
    element = await createElement(t);
  });

  const rendererScrollbar = (terminal) => terminal._core._viewport._scrollableElement;

  const waitForOverflow = async (canScroll) => {
    await window.waitForFrames(
      () =>
        rendererScrollbar(element.terminal)._verticalScrollbar.isNeeded() === canScroll &&
        element.classList.contains("terminal--scrollbar-scrollable") === canScroll,
      { description: `the real terminal scrollbar overflow to become ${canScroll}` },
    );
  };

  it("hides fitting chrome, shows overflowing chrome and retires activity when output fits again", async () => {
    element.terminal.clear();
    await waitForOverflow(false);
    const track = element.querySelector(".scrollbar.vertical, .xterm-scrollbar.xterm-vertical");
    assert.equal(getComputedStyle(track).visibility, "hidden");
    element.revealScrollbar();
    assert.equal(element.classList.contains("terminal--scrollbar-active"), false);

    await writeOutput(element.terminal, "visible output\r\n".repeat(element.terminal.rows * 3));
    await waitForOverflow(true);
    assert.equal(getComputedStyle(track).visibility, "visible");
    element.revealScrollbar();
    assert.equal(element.classList.contains("terminal--scrollbar-active"), true);

    element.terminal.clear();
    await waitForOverflow(false);
    assert.equal(getComputedStyle(track).visibility, "hidden");
    assert.equal(element.classList.contains("terminal--scrollbar-active"), false);
  });

  it("updates real scrollbar presence after alternate-buffer switches and viewport resize", async () => {
    await writeOutput(element.terminal, "scrollback\r\n".repeat(80));
    await waitForOverflow(true);
    await writeOutput(element.terminal, "\x1b[?1049h");
    await waitForOverflow(false);
    await writeOutput(element.terminal, "\x1b[?1049l");
    await waitForOverflow(true);
    element.terminal.resize(80, 200);
    element.terminal.clear();
    await waitForOverflow(false);
    await writeOutput(element.terminal, "fitting rows\r\n".repeat(20));
    await waitForOverflow(false);
    element.terminal.resize(80, 8);
    await waitForOverflow(true);
  });

  it("disables the renderer hide timer for real output, programmatic scroll and wheel", async (testContext) => {
    const scrollable = rendererScrollbar(element.terminal);
    assert.equal(scrollable._revealOnScroll, false);
    const hide = testContext.mock.method(scrollable._hideTimeout, "cancelAndSet");
    const scroll = testContext.mock.fn();
    const subscription = scrollable.onScroll(scroll);
    try {
      await writeOutput(element.terminal, "scrollback\r\n".repeat(80));
      await waitForOverflow(true);
      element.terminal.scrollToTop();
      element.terminal.scrollToBottom();
      scrollable
        .getDomNode()
        .dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -120 }));
      await wait(50);
      assert.ok(scroll.mock.callCount() > 0);
      assert.equal(hide.mock.callCount(), 0);
      assert.equal(element.classList.contains("terminal--scrollbar-active"), false);
    } finally {
      subscription.dispose();
    }
  });

  it("reports accepted terminal navigation, including a Shift-Page boundary, but not typing", (testContext) => {
    const reveal = testContext.mock.method(element, "revealScrollbar", () => {});
    const key = (name, code, shiftKey = false) =>
      element.terminal.textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: name,
          keyCode: code,
          shiftKey,
        }),
      );
    key("ArrowUp", 38);
    assert.equal(reveal.mock.callCount(), 1);
    key("PageUp", 33, true);
    assert.equal(reveal.mock.callCount(), 2);
    key("Tab", 9);
    assert.equal(reveal.mock.callCount(), 3);
    key("a", 65);
    assert.equal(reveal.mock.callCount(), 3);
  });

  it("keeps programmatic scroll and new output quiet but reports a handled same-match find request", async (testContext) => {
    await new Promise((resolve) => element.terminal.write("row\r\n".repeat(100), resolve));
    const reveal = testContext.mock.method(element, "revealScrollbar", () => {});
    const scroll = testContext.mock.fn();
    const subscription = element.terminal.onScroll(scroll);
    element.terminal.scrollLines(-1);
    element.terminal.scrollToTop();
    element.terminal.scrollToBottom();
    await new Promise((resolve) => element.terminal.write("new output\r\n".repeat(20), resolve));
    assert.ok(scroll.mock.callCount() > 0);
    assert.equal(reveal.mock.callCount(), 0);
    assert.equal(element.classList.contains("terminal--scrollbar-active"), false);
    subscription.dispose();
    element.findPalette.term = "row";
    element.findPalette.resultCount = 1;
    testContext.mock.method(element.findPalette.searchAddon, "findNext", () => true);
    element.findNext();
    assert.equal(reveal.mock.callCount(), 1);
  });

  it("does not extend or clear a navigation deadline when wheel or native scrolling follows it", async (testContext) => {
    await new Promise((resolve) => element.terminal.write("row\r\n".repeat(100), resolve));
    element.terminal.scrollToTop();
    let now = 0;
    let nextTimer = 0;
    const timers = new Map();
    testContext.mock.method(window.performance, "now", () => now);
    testContext.mock.method(window, "setTimeout", (callback, delay) => {
      const id = ++nextTimer;
      timers.set(id, { at: now + delay, callback });
      return id;
    });
    testContext.mock.method(window, "clearTimeout", (id) => timers.delete(id));
    const tick = (duration) => {
      now += duration;
      for (const [id, timer] of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.callback();
      }
    };
    try {
      element.revealScrollbar();
      tick(400);
      const scrollable = element.querySelector(".xterm-scrollable-element");
      scrollable.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 120 }),
      );
      element.terminal.scrollLines(1);
      assert.equal(element.classList.contains("terminal--scrollbar-active"), true);
      tick(299);
      assert.equal(element.classList.contains("terminal--scrollbar-active"), true);
      tick(1);
      assert.equal(element.classList.contains("terminal--scrollbar-active"), false);
      element.terminal.scrollToBottom();
      scrollable.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -120 }),
      );
      tick(100);
      assert.equal(element.classList.contains("terminal--scrollbar-active"), false);
    } finally {
      testContext.mock.restoreAll();
    }
  });

  it("keeps xterm's drag state until release outside the terminal", (testContext) => {
    const thumb = element.querySelector(".slider, .xterm-slider");
    const activeClass = thumb.classList.contains("xterm-slider") ? "xterm-active" : "active";
    // Exercise xterm's supported window-listener fallback for uncaptured pointers.
    testContext.mock.method(thumb, "setPointerCapture", () => {
      throw new Error("No active pointer");
    });
    thumb.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        button: 0,
        buttons: 1,
      }),
    );
    assert.equal(thumb.classList.contains(activeClass), true);
    window.dispatchEvent(
      new PointerEvent("pointermove", { pointerId: 1, buttons: 1, clientX: -100, clientY: -100 }),
    );
    assert.equal(thumb.classList.contains(activeClass), true);
    window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, buttons: 0 }));
    assert.equal(thumb.classList.contains(activeClass), false);
    assert.equal(element.classList.contains("terminal--scrollbar-active"), false);
  });

  it("retires the shared renderer activity and removes its visible class", async () => {
    await writeOutput(element.terminal, "scrollback\r\n".repeat(80));
    await waitForOverflow(true);
    element.revealScrollbar();
    assert.equal(element.classList.contains("terminal--scrollbar-active"), true);
    element.destroy();
    assert.equal(element.classList.contains("terminal--scrollbar-active"), false);
    element.revealScrollbar();
    assert.equal(element.classList.contains("terminal--scrollbar-active"), false);
  });

  it("jumps immediately on an xterm track press and cancels pending smooth scrolling", () => {
    const scrollable = element.terminal._core._viewport._scrollableElement;
    const model = scrollable._scrollable;
    scrollable.setScrollDimensions({ height: 200, scrollHeight: 2000 });
    model.setSmoothScrollDuration(1000);
    model.setScrollPositionNow({ scrollTop: 0 });
    model.setScrollPositionSmooth({ scrollTop: 1800 });
    assert.equal(model.hasPendingScrollAnimation(), true);

    const track = element.querySelector(
      ".xterm-scrollable-element > .scrollbar.vertical, .xterm-scrollable-element > .xterm-scrollbar.xterm-vertical",
    );
    const top = track.getBoundingClientRect().top;
    const expected =
      scrollable._verticalScrollbar._scrollbarState.getDesiredScrollPositionFromOffset(140);
    track.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        buttons: 1,
        pointerId: 1,
        pointerType: "mouse",
        clientY: top + 140,
      }),
    );
    assert.equal(model.getCurrentScrollPosition().scrollTop, expected);
    assert.ok(expected > 0);
    assert.equal(model.hasPendingScrollAnimation(), false);
    track.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        button: 0,
        pointerId: 1,
        pointerType: "mouse",
      }),
    );
  });
});
