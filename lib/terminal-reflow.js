const { rowWidth } = require("./terminal-view-state");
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
  if (Object.keys(source._combined).length || Object.keys(source._extendedAttrs).length) {
    target.copyCellsFrom(source, from, to, count, reverse);
    return;
  }
  const input = source._data,
    output = target._data;
  if (target === source) {
    output.copyWithin(to * WORDS, from * WORDS, (from + count) * WORDS);
    return;
  }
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

// A regular destination spans at most two old rows. Start at its
// absolute cell offset, so clipped prefixes need no cursor bookkeeping.
function copyRow(lines, first, oldCols, target, start, count) {
  const source = first + Math.floor(start / oldCols);
  const x = start % oldCols;
  const left = Math.min(count, oldCols - x);
  if (left < count) copyCells(target, lines.get(source + 1), 0, left, count - left, true);
  copyCells(target, lines.get(source), x, 0, left, true);
}

function copyPaddedRow(lines, first, target, cells, plan) {
  // Both layouts are consumed from the end. Use the saved source
  // widths because earlier writes can already have moved a wide glyph.
  while (cells > 0) {
    if (!plan.available) plan.available = plan.sources[--plan.source];
    const count = Math.min(plan.available, cells);
    plan.available -= count;
    cells -= count;
    copyCells(target, lines.get(first + plan.source), plan.available, cells, count, true);
  }
}

// A wide character can move an entire run of subsequent wrap points.
// Remember only the exceptional breaks and keep ordinary lines on the
// fixed-stride path. The source widths must be read before any writes.
function paddedBreaks(lines, first, last, oldCols, cols, room) {
  const sources = new Uint32Array(last - first + 1);
  let remaining = 0;
  for (let i = first; i <= last; i++) {
    const length = rowWidth(lines, i, oldCols);
    sources[i - first] = length;
    remaining += length;
  }
  const breaks = [];
  let row = 0,
    x = 0,
    parts = 1;
  while (remaining > cols) {
    x += cols;
    if (x > sources[row]) {
      x -= sources[row];
      row++;
    }
    if (lines.get(first + row).getWidth(x - 1) === 2) {
      // Older parts cannot survive the trim. Count their padding, but
      // retain break positions only for the suffix we might actually copy.
      if (remaining <= room * cols) breaks.push(parts - 1);
      x--;
      remaining++;
    }
    remaining -= cols;
    parts++;
  }
  return {
    sources,
    breaks,
    parts,
    tail: remaining,
    source: last - first,
    available: sources[last - first],
  };
}

function splitRows(buffer, cols) {
  const { lines } = buffer;
  const length = lines.length;
  const oldCols = buffer._cols;
  const reflowCursor = buffer._optionsService.rawOptions.reflowCursorLine;
  const room = lines.maxLength - length;
  // Only the final source row of each group stores a length. Validate
  // every group before modifying the buffer.
  const widths = new Uint32Array(length);
  let padded;
  let added = 0;
  let changed = false;
  for (let last = length - 1; last >= 0;) {
    let first = last;
    let irregular = false;
    const line = lines.get(last);
    const tail = line[compactText]?.length ?? line.getTrimmedLength();
    if (line.length !== oldCols || tail > oldCols) return false;
    while (first > 0 && lines.get(first).isWrapped) {
      const previous = lines.get(first - 1);
      if (previous.length !== oldCols) return false;
      if (
        !previous.hasContent(oldCols - 1) &&
        previous.getWidth(oldCols - 1) === 1 &&
        lines.get(first).getWidth(0) === 2
      )
        irregular = true;
      first--;
    }
    // A cleared final continuation still belongs to the source group.
    if (!tail && first !== last) irregular = true;
    // Each split below the cursor can raise ybase until the history fills,
    // moving the row xterm exempts from reflow.
    const cursor = buffer.ybase + buffer.y + Math.min(added, room);
    const width = (last - first) * oldCols + tail;
    if (width > cols && (reflowCursor || cursor < first || cursor > last)) {
      for (let boundary = cols - 1; !irregular && boundary < width; boundary += cols) {
        const source = lines.get(first + Math.floor(boundary / oldCols));
        irregular = source.getWidth(boundary % oldCols) === 2;
      }
      let parts = Math.ceil(width / cols);
      if (irregular) {
        const roomLeft = lines.maxLength - (length - 1 - last + added);
        const plan = paddedBreaks(lines, first, last, oldCols, cols, roomLeft);
        parts = plan.parts;
        if (roomLeft > 0) (padded ??= new Map()).set(last, plan);
      }
      widths[last] = width;
      added += parts - (last - first + 1);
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
    const plan = padded?.get(last);
    const original = plan?.sources.length ?? Math.ceil(width / oldCols);
    const parts = plan?.parts ?? Math.ceil(width / cols);
    const first = last + 1 - original;
    if (parts > original && inserts) inserts.push({ index: last + 1, amount: parts - original });
    for (let part = parts - 1; part > 0 && dest > 0; part--) {
      const start = part * cols;
      let cells = Math.min(cols, width - start);
      if (plan) {
        cells = part === parts - 1 ? plan.tail : cols;
        if (plan.breaks.at(-1) === part) {
          plan.breaks.pop();
          cells--;
        }
      }
      const target =
        part >= original
          ? (storage?.continuation(cells) ?? buffer.getBlankLine(undefined, true))
          : lines.get(first + part);
      if (plan) copyPaddedRow(lines, first, target, cells, plan);
      else copyRow(lines, first, oldCols, target, start, cells);
      if (part < original && cells < cols) target.setCell(cells, buffer.getNullCell());
      layout[--dest] = target;
    }
    if (dest > 0) {
      const head = lines.get(first);
      if (plan?.breaks[0] === 0) head.setCell(cols - 1, buffer.getNullCell());
      layout[--dest] = head;
    }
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

// Read a logical line from left to right. When growing, the write head
// can never overtake the read head. Keep the original BufferLine objects
// at the front of the group and only allocate space for rows we reach.
function joinGroup(lines, first, last, oldCols, cols, storage, empty) {
  let dest = first;
  let target = lines.get(first);
  let filled = rowWidth(lines, first, oldCols);
  storage.grow(target, cols);
  for (let i = first + 1; i <= last; i++) {
    const source = lines.get(i);
    const length = rowWidth(lines, i, oldCols);
    // A previous cursor exemption may have clipped the second cell
    // of a wide glyph. xterm normally fills that cell before copying.
    if (length > oldCols) storage.grow(source, oldCols);
    for (let x = 0; x < length;) {
      if (filled === cols) {
        const previous = target;
        target = lines.get(++dest);
        storage.grow(target, cols);
        filled = 0;
        // A double-width glyph at the edge belongs to the next row.
        // Leave the padding cell empty, including its background.
        if (previous.getWidth(cols - 1) === 2) {
          copyCells(target, previous, cols - 1, 0, 1, false);
          previous.setCell(cols - 1, empty);
          filled++;
        }
      }
      const count = Math.min(length - x, cols - filled);
      copyCells(target, source, x, filled, count, false);
      filled += count;
      x += count;
    }
  }
  storage.pad(target, filled);
  // Erasing to the end of a wrapped line can leave an empty last row.
  while (dest > first && !lines.get(dest).getTrimmedLength()) dest--;
  return dest;
}

function widenRows(buffer, cols, rows) {
  const { lines, _cols: oldCols } = buffer;
  const length = lines.length;
  const cursor = buffer._optionsService.rawOptions.reflowCursorLine ? -1 : buffer.ybase + buffer.y;
  for (let i = 0; i < length; i++) if (lines.get(i).length !== oldCols) return false;
  const storage = rowStorage(buffer, cols);
  const empty = buffer.getNullCell();
  // Deletion listeners must see the old layout. With no markers, compact
  // directly toward the front, always behind the next unread group.
  const layout = lines.onDeleteEmitter.hasListeners() ? new Array(length) : null;
  const deletions = [];
  let dest = 0;
  for (let first = 0; first < length;) {
    let last = first;
    while (last + 1 < length && lines.get(last + 1).isWrapped) last++;
    let end = last;
    if (last > first && (cursor < first || cursor > last)) {
      end = joinGroup(lines, first, last, oldCols, cols, storage, empty);
    } else {
      for (let i = first; i <= last; i++) storage.grow(lines.get(i), oldCols);
    }
    for (let i = first; i <= end; i++) {
      if (layout) layout[dest] = lines.get(i);
      else if (dest !== i) lines.set(dest, lines.get(i));
      dest++;
    }
    if (layout && end < last) deletions.push({ index: dest, amount: last - end });
    first = last + 1;
  }
  if (dest === length) return true;
  buffer.scrollTop = 0;
  buffer.scrollBottom = rows - 1;
  for (const event of deletions) lines.onDeleteEmitter.fire(event);
  if (layout) for (let i = 0; i < dest; i++) lines.set(i, layout[i]);
  for (let i = dest; i < length; i++) lines.set(i, undefined);
  lines.length = dest;
  buffer._reflowLargerAdjustViewport(cols, rows, length - dest);
  return true;
}

function widen(terminal, buffer, cols, rows) {
  const native = buffer.resize;
  function resize(width, height) {
    delete buffer.resize;
    // Prepare cells before xterm starts its growth pass. It will see the
    // final widths and still handle the cursor, scroll region and cleanup.
    const joined =
      width === cols && height === rows && buffer._cols < width && widenRows(buffer, width, height);
    if (!joined) return native.call(buffer, width, height);
    // xterm must still resize the viewport and schedule memory cleanup,
    // but rejoining the surviving continuations would corrupt their text.
    function alreadyJoined() {
      delete buffer._reflowLarger;
    }
    buffer._reflowLarger = alreadyJoined;
    try {
      return native.call(buffer, width, height);
    } finally {
      if (buffer._reflowLarger === alreadyJoined) delete buffer._reflowLarger;
    }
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
      !Object.hasOwn(buffer, "_reflowLarger") &&
      typeof buffer._reflowLarger === "function" &&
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
