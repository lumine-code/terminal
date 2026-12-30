const { WORDS, compactText } = require("./compact-history");
const { rowStorage, deferCleanup, cancelReflowCleanup } = require("./reflow-storage");

// xterm 6.0.0 allocates all continuations before trimming, and grows
// every row before joining. Size only the surviving rows where possible.
const MIN_HISTORY_ROWS = 1024;
const BATCH_ROWS = 4096;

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

// Simple cells (including ANSI colors) are just three contiguous words.
// xterm also maintains per-column tables for combined glyphs and extended
// attributes. Use its copy routine when either table contains entries.
function copyCells(target, source, from, to, count, reverse) {
  if (
    target === source ||
    Object.keys(source._combined).length ||
    Object.keys(source._extendedAttrs).length
  ) {
    target.copyCellsFrom(source, from, to, count, reverse);
    return;
  }
  const input = source._data,
    output = target._data;
  for (
    let i = from * WORDS, j = to * WORDS, stop = i + count * WORDS;
    i < stop;
    i += WORDS, j += WORDS
  ) {
    output[j] = input[i];
    output[j + 1] = input[i + 1];
    output[j + 2] = input[i + 2];
  }
}

// A narrower destination row spans at most two source rows. Copy from
// the right so retained BufferLines can be updated in place without
// destroying cells that an earlier destination still needs.
function copyRow(lines, first, oldCols, target, start, count) {
  const source = first + Math.floor(start / oldCols);
  const x = start % oldCols;
  const left = Math.min(count, oldCols - x);
  if (left < count) copyCells(target, lines.get(source + 1), 0, left, count - left, true);
  copyCells(target, lines.get(source), x, 0, left, true);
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
    const tail = line[compactText]?.length ?? line.getTrimmedLength();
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
  const inserts = lines.onInsertEmitter.hasListeners() ? [] : null;
  const storage = length >= BATCH_ROWS ? rowStorage(buffer, cols) : null;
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
    if (parts > original && inserts) inserts.push({ index: last + 1, amount: parts - original });
    for (let part = parts - 1; part > 0 && dest > 0; part--) {
      const start = part * cols;
      const cells = Math.min(cols, width - start);
      const target =
        part >= original
          ? (storage?.continuation(cells) ?? buffer.getBlankLine(undefined, true))
          : lines.get(first + part);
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
  for (let i = (inserts?.length ?? 0) - 1; i >= 0; i--) {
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

// An ordinary widening often folds every continuation back into its
// original line. Never expand rows that won't survive the merge.
function planJoins(buffer, cols) {
  const { lines } = buffer;
  const oldCols = buffer._cols;
  const length = lines.length;
  const cursor = buffer._optionsService.rawOptions.reflowCursorLine ? -1 : buffer.ybase + buffer.y;
  const widths = new Uint32Array(length);
  let removed = 0;
  let skippedCursor = false;
  for (let first = 0; first < length;) {
    let last = first;
    while (last + 1 < length && lines.get(last + 1).isWrapped) {
      const previous = lines.get(last);
      last++;
      if (previous.length !== oldCols) return false;
      if (
        !previous.hasContent(oldCols - 1) &&
        previous.getWidth(oldCols - 1) === 1 &&
        lines.get(last).getWidth(0) === 2
      )
        return false;
    }
    if (lines.get(last).length !== oldCols) return false;
    if (last > first && cursor >= first && cursor <= last) {
      skippedCursor = true;
    } else if (last > first) {
      // Deleting rows below the cursor would move the exemption before
      // xterm checks it a second time during the normal resize pass.
      if (skippedCursor) return false;
      const tail = lines.get(last).getTrimmedLength();
      const width = (last - first) * oldCols + tail;
      if (!tail || tail > oldCols || width > cols) return false;
      widths[first] = width;
      removed += last - first;
    }
    first = last + 1;
  }
  return { widths, removed };
}

function widenRows(buffer, cols, rows) {
  const { lines, _cols: oldCols } = buffer;
  const length = lines.length;
  const storage = rowStorage(buffer, cols);
  const plan = planJoins(buffer, cols);
  // For partial joins and wide characters, prepare blank space in
  // batches but let xterm decide the new boundaries and marker events.
  if (!plan || !plan.removed) {
    for (let i = 0; i < length; i++) {
      const row = lines.get(i);
      if (row.length === oldCols) storage.grow(row, oldCols);
    }
    return;
  }
  const { widths, removed } = plan;
  // Deletion listeners must see the old layout. With no markers, compact
  // directly toward the front, always behind the next unread group.
  const layout = lines.onDeleteEmitter.hasListeners() ? new Array(length - removed) : null;
  const deletions = [];
  let dest = 0;
  for (let i = 0; i < length; i++) {
    const target = lines.get(i);
    if (layout) layout[dest] = target;
    else if (dest !== i) lines.set(dest, target);
    dest++;
    const width = widths[i];
    storage.grow(target, width || oldCols);
    if (!width) continue;
    const first = i;
    for (let x = oldCols; x < width; x += oldCols) {
      copyCells(target, lines.get(++i), 0, x, Math.min(oldCols, width - x), false);
    }
    if (layout) deletions.push({ index: dest, amount: i - first });
  }
  // Match xterm's marker notifications before publishing the new layout.
  buffer.scrollTop = 0;
  buffer.scrollBottom = rows - 1;
  for (const event of deletions) lines.onDeleteEmitter.fire(event);
  if (layout) for (let i = 0; i < dest; i++) lines.set(i, layout[i]);
  for (let i = dest; i < length; i++) lines.set(i, undefined);
  lines.length = dest;
  buffer._reflowLargerAdjustViewport(cols, rows, removed);
}

function widen(terminal, buffer, cols, rows) {
  const native = buffer.resize;
  function resize(width, height) {
    delete buffer.resize;
    // Prepare cells before xterm starts its growth pass. It will see the
    // final widths and still handle the cursor, scroll region and cleanup.
    if (width === cols && height === rows && buffer._cols < width) widenRows(buffer, width, height);
    return native.call(buffer, width, height);
  }
  buffer.resize = resize;
  try {
    return terminal.resize(cols, rows);
  } finally {
    if (buffer.resize === resize) delete buffer.resize;
  }
}

function resizeTerminal(terminal, cols, rows) {
  if (!supported || cols === terminal.cols) return terminal.resize(cols, rows);
  cancelReflowCleanup(terminal);
  const sameHeight = rows === terminal.rows;
  const buffer = terminal._core?.buffers?.normal;
  if (
    !buffer?._isReflowEnabled ||
    typeof buffer._reflowSmaller !== "function" ||
    Object.hasOwn(buffer, "_reflowSmaller")
  ) {
    return terminal.resize(cols, rows);
  }

  if (cols > terminal.cols) {
    if (
      sameHeight &&
      buffer.lines.length >= BATCH_ROWS &&
      buffer.ybase > 0 &&
      buffer.ybase + rows === buffer.lines.length &&
      !Object.hasOwn(buffer, "resize") &&
      typeof buffer._reflowLargerAdjustViewport === "function"
    )
      return widen(terminal, buffer, cols, rows);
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
    if (sameHeight && lines.length >= BATCH_ROWS && terminal.cols === cols)
      deferCleanup(terminal, buffer);
  } finally {
    if (buffer._reflowSmaller === reflow) delete buffer._reflowSmaller;
  }
}

module.exports = { resizeTerminal, cancelReflowCleanup };
