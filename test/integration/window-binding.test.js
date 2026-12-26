const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { bindTerminalWindow } = require("../../lib/window-binding");

describe("Terminal presentation frame transfer", () => {
  it("retires all old-window queues and repaints them in the destination", (t) => {
    const oldWindow = {
      cancelAnimationFrame: t.mock.fn(),
      clearInterval: t.mock.fn(),
      document: { removeEventListener: t.mock.fn() },
    };
    const newWindow = {};
    const selection = {
      _refreshAnimationFrame: 12,
      _dragScrollIntervalTimer: 14,
      _mouseMoveListener() {},
      _mouseUpListener() {},
      refresh: t.mock.fn(),
    };
    const ruler = { _animationFrame: 13, _queueRefresh: t.mock.fn() };
    const viewport = {
      getScrollPosition: () => ({ scrollTop: 120, scrollLeft: 0 }),
      setScrollPosition: t.mock.fn(),
    };
    const phases = [];
    const blink = {
      isPaused: false,
      pause: () => phases.push("pause"),
      resume: () => phases.push("resume"),
    };
    const core = {
      _document: oldWindow.document,
      _coreBrowserService: { window: oldWindow, isFocused: true },
      _renderService: {
        _renderDebouncer: { _animationFrame: 11 },
        _renderer: { value: { _cursorBlinkStateManager: { value: blink } } },
      },
      _selectionService: selection,
      _overviewRulerRenderer: ruler,
      _viewport: { _scrollableElement: viewport },
    };
    const parent = { ownerDocument: { defaultView: newWindow } };
    const terminal = {
      _core: core,
      rows: 24,
      open() {
        core._coreBrowserService.window = newWindow;
      },
      refresh: t.mock.fn(),
    };
    bindTerminalWindow(terminal, parent);
    assert.deepEqual(globalThis.callArgs(oldWindow.cancelAnimationFrame), [[11], [12], [13]]);
    globalThis.assertCalledWith(oldWindow.clearInterval, 14);
    globalThis.assertCalledWith(
      oldWindow.document.removeEventListener,
      "mousemove",
      selection._mouseMoveListener,
    );
    globalThis.assertCalledWith(
      oldWindow.document.removeEventListener,
      "mouseup",
      selection._mouseUpListener,
    );
    globalThis.assertCalledWith(viewport.setScrollPosition, { scrollTop: 120, scrollLeft: 0 });
    assert.equal(selection._refreshAnimationFrame, undefined);
    assert.equal(ruler._animationFrame, undefined);
    assert.ok(selection.refresh.mock.callCount() > 0);
    globalThis.assertCalledWith(ruler._queueRefresh, true);
    assert.deepEqual(phases, ["pause", "resume"]);
    assert.equal(core._document, parent.ownerDocument);
  });
});
