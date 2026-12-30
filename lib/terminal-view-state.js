// xterm 6 moves the original BufferLine objects during reflow. Its marker
// offsets can drift if narrowing also discards rows from a full scrollback.
// Remember the rows at the boundaries of each logical line instead.
function rowWidth(lines, row, cols) {
  const line = lines.get(row);
  const next = row + 1 < lines.length && lines.get(row + 1);
  if (!next?.isWrapped) return line.getTrimmedLength();
  // A double-width glyph that would straddle a wrap leaves a null cell.
  // An actual space in that column still counts.
  if (!line.hasContent(cols - 1) && line.getWidth(cols - 1) === 1 && next.getWidth(0) === 2) {
    return cols - 1;
  }
  return cols;
}

function logicalPosition(lines, cols, y, x = 0, previous) {
  let first = y;
  let offset = x;
  while (first > 0 && lines.get(first).isWrapped) {
    // Ordered search results often occupy consecutive continuation rows.
    if (first === previous?.row) return { first: previous.first, offset: offset + previous.offset };
    first--;
    offset += rowWidth(lines, first, cols);
  }
  return { first, offset };
}

function logicalTail(lines, cols, y) {
  let last = y;
  let width = rowWidth(lines, y, cols);
  while (last + 1 < lines.length && lines.get(last + 1).isWrapped) {
    last++;
    width += rowWidth(lines, last, cols);
  }
  return { after: last + 1, width };
}

function capturePosition(state, { x, y }) {
  const { lines, cols, reflow } = state;
  if (y < 0 || y >= lines.length) return;
  if (!reflow) return { x, y, line: lines.get(y) };

  const { first, offset } = logicalPosition(lines, cols, y, x);
  const tail = logicalTail(lines, cols, y);
  return {
    x,
    y,
    first,
    offset,
    remaining: tail.width - x,
    line: lines.get(first),
    after: tail.after < lines.length ? lines.get(tail.after) : undefined,
  };
}

function captureTerminalView(terminal, nextCols) {
  const { buffer, _selectionService: selection } = terminal._core;
  const { lines } = buffer;
  const state = {
    buffer,
    lines,
    cols: terminal.cols,
    rows: terminal.rows,
    trimmed: 0,
    reflow: nextCols !== terminal.cols && buffer._isReflowEnabled,
    all: selection._model.isSelectAllActive,
    reversed: selection._model.areSelectionValuesReversed(),
    selectionStart: selection._model.selectionStart,
  };
  if (!state.all) {
    const range = terminal.getSelectionPosition();
    if (range) {
      state.start = capturePosition(state, range.start);
      state.end = capturePosition(state, range.end);
    }
  }
  if (buffer.ydisp !== buffer.ybase)
    state.viewport = capturePosition(state, { x: 0, y: buffer.ydisp });
  if (state.start || state.viewport) {
    state.subscription = lines.onTrim((count) => (state.trimmed += count));
  }
  return state;
}

function releaseTerminalView(state) {
  state.subscription?.dispose();
}

function locate(state, anchor, reflow) {
  const { lines, trimmed } = state;
  const original = anchor.first ?? anchor.y;
  const expected = original - trimmed;
  if (expected >= 0 && expected < lines.length && lines.get(expected) === anchor.line)
    return expected;
  if (!reflow) return -1;

  // Only a width change can insert/remove wrapped rows between anchors.
  // Search from the nearer end without translating or copying any text.
  if (original > lines.length / 2) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines.get(i) === anchor.line) return i;
    }
  } else {
    for (let i = 0; i < lines.length; i++) {
      if (lines.get(i) === anchor.line) return i;
    }
  }
  return -1;
}

function restorePosition(state, anchor, cols, end = false) {
  const { lines } = state;
  const reflow = state.reflow && state.cols !== cols;
  let row = locate(state, anchor, reflow);
  if (!reflow) {
    return row < 0 ? null : [Math.min(anchor.x, cols), anchor.y - state.trimmed];
  }

  if (row < 0) {
    // When the head of the first wrapped line was evicted, its surviving
    // suffix is still addressable relative to the next hard line break.
    if (!lines.get(0)?.isWrapped) return null;
    let last = 0;
    while (last + 1 < lines.length && lines.get(last + 1).isWrapped) last++;
    if ((last + 1 < lines.length ? lines.get(last + 1) : undefined) !== anchor.after) return null;
    let remaining = Math.max(0, anchor.remaining);
    for (let i = last; i >= 0; i--) {
      const width = rowWidth(lines, i, cols);
      if (remaining < width || (remaining === width && !end)) return [width - remaining, i];
      remaining -= width;
    }
    return null;
  }

  let offset = anchor.offset;
  while (row + 1 < lines.length && lines.get(row + 1).isWrapped) {
    const width = rowWidth(lines, row, cols);
    if (offset < width || (end && offset === width)) return [offset, row];
    offset -= width;
    row++;
  }
  return [Math.min(offset, cols), row];
}

function restoreSelection(terminal, state) {
  const selection = terminal._core._selectionService;
  let restored = false;
  const model = selection._model;
  // A scroll or resize listener may already have selected another range.
  // A vertical resize clears the model, while a trim mutates it in place.
  if (model.selectionStart && model.selectionStart !== state.selectionStart) return;
  if (!state.all && model.isSelectAllActive) return;
  if (
    state.selectionStart &&
    !model.selectionStart &&
    terminal.rows === state.rows &&
    !state.trimmed
  )
    return;
  if (state.all) {
    if (!model.isSelectAllActive) terminal.selectAll();
  } else if (state.start && state.end) {
    const start = restorePosition(state, state.start, terminal.cols);
    const end = restorePosition(state, state.end, terminal.cols, true);
    if (!start || !end || start[1] > end[1] || (start[1] === end[1] && start[0] >= end[0])) {
      if (terminal.hasSelection()) terminal.clearSelection();
    } else {
      // select(col, row, length) loses drag direction and conflates the
      // end of a row with column zero of the next hard line.
      model.clearSelection();
      model.selectionStart = state.reversed ? end : start;
      model.selectionEnd = state.reversed ? start : end;
      const anchor = model.selectionStart;
      selection._fireEventIfSelectionChanged();
      restored = model.selectionStart === anchor;
    }
  } else return;

  // The resize has already queued the first render. A later selection
  // frame would draw the new text with the old highlight for one paint.
  if (!terminal._core._renderService.hasRenderer()) return;
  if (selection._refreshAnimationFrame != null) {
    terminal._core._coreBrowserService.window.cancelAnimationFrame(
      selection._refreshAnimationFrame,
    );
  }
  selection._refresh();
  return restored;
}

function restoreTerminalView(terminal, state) {
  const core = terminal._core;
  const { buffer, lines } = state;
  if (core.buffer !== buffer || buffer.lines !== lines) return;
  const top = state.viewport
    ? (restorePosition(state, state.viewport, terminal.cols)?.[1] ?? 0)
    : buffer.ybase;
  const target = Math.min(top, buffer.ybase);
  // Public scrollToLine computes a delta from the pre-resize scrollbar,
  // whose old extent can clamp the target. Move the buffer first, then
  // publish the matching absolute position before the next paint.
  const service = core._bufferService;
  const atBottom = target === buffer.ybase && buffer === core.buffers.normal;
  if (buffer.ydisp !== target || (atBottom && service.isUserScrolling)) {
    service.scrollLines(target - buffer.ydisp);
  }
  if (core.buffer !== buffer || !core._renderService.hasRenderer()) return;
  const viewport = core._viewport;
  viewport._sync();
  viewport.scrollToLine(buffer.ydisp, true);
  return restoreSelection(terminal, state);
}

module.exports = {
  captureTerminalView,
  restoreTerminalView,
  releaseTerminalView,
  logicalPosition,
  logicalTail,
  rowWidth,
};
