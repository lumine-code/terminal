// xterm 6.0.0 allocates every continuation before trimming a full buffer.
// Keep its own resize, cell copying and events. For a populated
// history we can identify the surviving rows before allocating any of them.
const MIN_HISTORY_ROWS = 1024;
// If a later package hides its manifest, leave the entire resize to xterm.
function supportsReflowAdapter() {
  try {
    return require("@xterm/xterm/package.json").version === "6.0.0";
  } catch (error) {
    if (error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED") return false;
    throw error;
  }
}

const supported = supportsReflowAdapter();

// A narrower destination row spans at most two source rows. Copy from
// the right so retained BufferLines can be updated in place without
// destroying cells that an earlier destination still needs.
function copyRow(lines, first, oldCols, target, start, count) {
  const source = first + Math.floor(start / oldCols);
  const x = start % oldCols;
  const left = Math.min(count, oldCols - x);
  if (left < count) target.copyCellsFrom(lines.get(source + 1), 0, left, count - left, true);
  target.copyCellsFrom(lines.get(source), x, 0, left, true);
}

function splitRows(buffer, cols) {
  const { lines } = buffer;
  const length = lines.length;
  const oldCols = buffer._cols;
  const reflowCursor = buffer._optionsService.rawOptions.reflowCursorLine;
  const room = lines.maxLength - length;
  // Only the final source row of each group stores a length. Validate
  // every group before modifying the buffer. xterm handles wide glyphs
  // that straddle a boundary in either the old or the new layout.
  const widths = new Uint32Array(length);
  let added = 0;
  let changed = false;
  for (let last = length - 1; last >= 0;) {
    let first = last;
    const line = lines.get(last);
    const tail = line.getTrimmedLength();
    if (line.length !== oldCols || tail > oldCols) return false;
    while (first > 0 && lines.get(first).isWrapped) {
      const previous = lines.get(first - 1);
      if (
        previous.length !== oldCols ||
        (!previous.hasContent(oldCols - 1) &&
          previous.getWidth(oldCols - 1) === 1 &&
          lines.get(first).getWidth(0) === 2)
      )
        return false;
      first--;
    }
    if (!tail && first !== last) return false;
    // Each split below the cursor can raise ybase until the history fills,
    // moving the row xterm exempts from reflow.
    const cursor = buffer.ybase + buffer.y + Math.min(added, room);
    const width = (last - first) * oldCols + tail;
    if (width > cols && (reflowCursor || cursor < first || cursor > last)) {
      for (let boundary = cols - 1; boundary < width; boundary += cols) {
        const source = lines.get(first + Math.floor(boundary / oldCols));
        if (source.getWidth(boundary % oldCols) === 2) return false;
      }
      widths[last] = width;
      added += Math.ceil(width / cols) - (last - first + 1);
      changed = true;
    }
    last = first - 1;
  }
  if (!changed) return true;

  // Walk backwards to keep the newest rows. A continuation can survive
  // at row zero even when its first half falls out of the scrollback.
  const size = Math.min(lines.maxLength, length + added);
  const layout = new Array(size);
  const inserts = [];
  let dest = size;
  for (let last = length - 1; dest > 0;) {
    const width = widths[last];
    if (!width) {
      layout[--dest] = lines.get(last--);
      continue;
    }
    const original = Math.ceil(width / oldCols);
    const parts = Math.ceil(width / cols);
    const first = last + 1 - original;
    if (parts > original) inserts.push({ index: last + 1, amount: parts - original });
    for (let part = parts - 1; part > 0 && dest > 0; part--) {
      const target =
        part >= original ? buffer.getBlankLine(undefined, true) : lines.get(first + part);
      const start = part * cols;
      const cells = Math.min(cols, width - start);
      copyRow(lines, first, oldCols, target, start, cells);
      if (part < original && cells < cols) target.setCell(cells, buffer.getNullCell());
      layout[--dest] = target;
    }
    if (dest > 0) layout[--dest] = lines.get(first);
    last = first - 1;
  }
  const growth = size - length;
  if (buffer.ydisp === buffer.ybase) buffer.ydisp += growth;
  buffer.ybase += growth;
  buffer.savedY = Math.min(buffer.savedY + added, size - 1);
  lines.length = size;
  for (let i = 0; i < size; i++) lines.set(i, layout[i]);

  // Match xterm's order: notify surviving insertions in ascending order,
  // then account for every inserted row in the final trim notification.
  let offset = 0;
  for (let i = inserts.length - 1; i >= 0; i--) {
    const event = inserts[i];
    event.index += offset;
    offset += event.amount;
    lines.onInsertEmitter.fire(event);
  }
  if (added > growth) lines.onTrimEmitter.fire(added - growth);
  return true;
}

// The native multi-row path can finish at a negative destination when
// only part of the oldest logical line fits. In a recycled circular list,
// writing index -1 overwrites the newest line. Discard only that overflow.
function nativeReflow(buffer, native, width, height) {
  const { lines } = buffer;
  const set = lines.set;
  function setRetained(index, value) {
    if (index >= 0) set.call(lines, index, value);
  }
  const previous = Object.getOwnPropertyDescriptor(lines, "set");
  lines.set = setRetained;
  try {
    return native.call(buffer, width, height);
  } finally {
    if (lines.set === setRetained) {
      if (previous) Object.defineProperty(lines, "set", previous);
      else delete lines.set;
    }
  }
}

function resizeTerminal(terminal, cols, rows) {
  if (!supported || cols >= terminal.cols) return terminal.resize(cols, rows);
  const sameHeight = rows === terminal.rows;
  const buffer = terminal._core?.buffers?.normal;
  if (
    !buffer?._isReflowEnabled ||
    typeof buffer._reflowSmaller !== "function" ||
    Object.hasOwn(buffer, "_reflowSmaller")
  ) {
    return terminal.resize(cols, rows);
  }

  // Limit the adapter to this one resize. Restore before callbacks can
  // start a nested resize or switch buffers.
  const { lines } = buffer;
  const native = buffer._reflowSmaller;
  function reflow(width, height) {
    delete buffer._reflowSmaller;
    if (
      sameHeight &&
      width === cols &&
      height === rows &&
      lines.length >= MIN_HISTORY_ROWS &&
      buffer.ybase > 0 &&
      buffer.ybase + rows === lines.length &&
      splitRows(buffer, width)
    )
      return;
    return nativeReflow(buffer, native, width, height);
  }
  buffer._reflowSmaller = reflow;
  try {
    terminal.resize(cols, rows);
  } finally {
    if (buffer._reflowSmaller === reflow) delete buffer._reflowSmaller;
  }
}

module.exports = { resizeTerminal };
