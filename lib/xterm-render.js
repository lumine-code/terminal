// Keep the xterm 6 frame queue operations together. Never flush a
// different window's frame or drain another terminal's callbacks.
function renderQueue(terminal) {
  return terminal?._core?._renderService?._renderDebouncer;
}

function flushRender(terminal, window) {
  const debouncer = renderQueue(terminal);
  if (typeof debouncer?._innerRefresh !== "function") return;
  if (debouncer._animationFrame != null) {
    window.cancelAnimationFrame(debouncer._animationFrame);
    debouncer._animationFrame = undefined;
  }
  debouncer._innerRefresh();
}

// Closing inside onRender disposes the renderer before the viewport
// callbacks queued for the end of the same frame can read its dimensions.
function discardRenderCallbacks(terminal) {
  const callbacks = renderQueue(terminal)?._refreshCallbacks;
  if (Array.isArray(callbacks)) callbacks.length = 0;
}

function hasVisibleText(terminal) {
  // Use the same trimmed length as translateToString(true) without
  // constructing a string or a public wrapper for each inspected row.
  const { lines, ydisp } = terminal._core.buffer;
  const end = Math.min(lines.length, ydisp + terminal.rows);
  for (let row = ydisp; row < end; row++) {
    if (lines.get(row).getTrimmedLength()) return true;
  }
  return false;
}

// ED 2 clears the live screen, not a viewport scrolled into history.
// Compare the extent of the old and new screens only for that operation.
function screenTextRows(terminal) {
  const { lines, ydisp, ybase } = terminal._core.buffer;
  if (ydisp !== ybase) return 0;
  for (let row = Math.min(ydisp + terminal.rows, lines.length) - 1; row >= ydisp; row--) {
    if (lines.get(row).getTrimmedLength()) return row - ydisp + 1;
  }
  return 0;
}

// Only defer the row callback on xterm 6's render debouncer. Its other frame
// callbacks (viewport geometry, scrolling) must still run. Use the actual
// paint slot as the deadline for a drained batch. If the screen is still
// incomplete, carry the union of dirty rows into the next request.
function deferRows(terminal, ready) {
  const debouncer = renderQueue(terminal);
  const render = debouncer?._renderCallback;
  if (typeof render !== "function") return;
  let first = Infinity;
  let last = -1;
  function collect(start, end) {
    first = Math.min(first, start);
    last = Math.max(last, end);
    if (!ready()) return;
    // Restore before publishing. A render listener can start another
    // resize, write more data or destroy the session synchronously.
    debouncer._renderCallback = render;
    render.call(debouncer, first, last);
  }
  debouncer._renderCallback = collect;
  return () => {
    if (debouncer._renderCallback !== collect) return;
    debouncer._renderCallback = render;
    if (last >= first) terminal.refresh(first, last);
  };
}

module.exports = {
  screenTextRows,
  renderQueue,
  flushRender,
  discardRenderCallbacks,
  hasVisibleText,
  deferRows,
};
