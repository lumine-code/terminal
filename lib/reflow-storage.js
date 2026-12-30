const { WORDS, compactText, storeText } = require("./compact-history");

// Allocate disjoint views in small batches on large width changes.
const BATCH_BYTES = 64 * 1024;
const capacities = new WeakMap();

function resizeBatched(cols, fill) {
  const capacity = capacities.get(this._data.buffer);
  if (capacity && cols === this.length) return cols * 2 < capacity;
  const native = Object.getPrototypeOf(this).resize;
  if (capacity && cols < this.length) {
    native.call(this, cols, fill);
    return cols * 2 < capacity;
  }
  // An unrelated xterm resize assumes byteOffset=0 and could otherwise
  // overwrite neighboring rows. Detach first, then use xterm's grow path.
  if (capacity) this._data = this._data.slice();
  return native.call(this, cols, fill);
}

function cleanupBatched() {
  const capacity = capacities.get(this._data.buffer);
  if (capacity && this.length * 2 >= capacity) return 0;
  return Object.getPrototypeOf(this).cleanupMemory.call(this);
}

const constructors = new WeakMap();

// BufferLine in xterm 6.0.0 always creates its own typed array, even
// at zero columns. Initialize the same five fields directly around a
// disjoint slice. Use its prototype without modifying xterm's methods.
// Keep a stable constructor across width changes, scoped to this xterm copy.
function continuationType(Line) {
  const cached = constructors.get(Line);
  if (cached) return cached;
  function Continuation(allocate, cols) {
    this.isWrapped = true;
    this._combined = {};
    this._extendedAttrs = {};
    this._data = allocate(this);
    this.length = cols;
  }
  Continuation.prototype = Line.prototype;
  constructors.set(Line, Continuation);
  return Continuation;
}

function rowStorage(buffer, cols) {
  const Line = buffer.lines.get(0).constructor;
  const stride = cols * WORDS;
  const count = Math.max(1, Math.floor(BATCH_BYTES / (4 * stride)));
  const empty = buffer.getNullCell();
  const blank = new Line(cols, empty)._data;
  let batch,
    next = count;
  let padding = blank;
  function pad(row, cells) {
    if (cells === cols) return;
    const start = cells * WORDS;
    // Logs often have the same length for many successive rows.
    if (padding.length !== stride - start) padding = blank.subarray(start);
    row._data.set(padding, start);
  }

  function allocate(line) {
    if (next === count) {
      batch = new Uint32Array(stride * count);
      capacities.set(batch.buffer, cols);
      next = 0;
    }
    const offset = next++ * stride;
    const data = batch.subarray(offset, offset + stride);
    line.resize = resizeBatched;
    line.cleanupMemory = cleanupBatched;
    return data;
  }

  const Continuation = continuationType(Line);

  return {
    pad,
    continuation(cells) {
      const row = new Continuation(allocate, cols);
      pad(row, cells);
      return row;
    },
    // width includes any cells the merge will write immediately.
    grow(row, width) {
      if (row[compactText] !== undefined && width === row.length) {
        row.length = cols;
        return;
      }
      const old = row._data;
      const capacity = capacities.get(old.buffer) ?? old.buffer.byteLength / (4 * WORDS);
      if (capacity >= cols) {
        row._data = new Uint32Array(old.buffer, old.byteOffset, stride);
      } else {
        row._data = allocate(row);
        row._data.set(old);
      }
      pad(row, width);
      row.length = cols;
    },
  };
}

// A reduction from 88 to 42 columns crosses xterm's 2:1 compaction
// threshold. Give a reversal a chance to reuse the original capacity
// before xterm starts copying the whole history on idle frames.
const CLEANUP_DELAY_MS = 500;
const queued = new WeakMap();

function cancelReflowCleanup(terminal) {
  const timer = queued.get(terminal);
  if (timer !== undefined) {
    clearTimeout(timer);
    queued.delete(terminal);
  }
}

function deferCleanup(terminal, buffer) {
  const queue = buffer._memoryCleanupQueue;
  if (queue?._tasks?.length !== 1 || terminal._core._store?.isDisposed || queued.has(terminal))
    return;
  const cols = buffer._cols;
  const task = queue._tasks[0];
  queue.clear();
  const timer = setTimeout(() => {
    if (queued.get(terminal) !== timer) return;
    queued.delete(terminal);
    if (terminal._core.buffers.normal !== buffer || buffer._cols !== cols || queue._tasks.length)
      return;
    if (cols < 32) {
      queue.enqueue(task);
      return;
    }
    const empty = buffer.getNullCell().content;
    const codes = [];
    const lines = buffer.lines;
    let offset = 0;
    let pass = 0;
    queue.enqueue(() => {
      if (
        terminal._core._store?.isDisposed ||
        terminal._core.buffers.normal !== buffer ||
        buffer._cols !== cols ||
        lines !== buffer.lines
      )
        return false;
      // Bound rows examined, including rows that need no work. Keep
      // xterm's compaction threshold per row even for shared batches.
      const end = Math.min(offset + 256, lines.length);
      while (offset < end) {
        const row = lines.get(offset++);
        if (row[compactText] !== undefined) continue;
        const data = row._data;
        const capacity = capacities.get(data.buffer) ?? data.buffer.byteLength / (4 * WORDS);
        if (capacity <= 2 * cols || row.length !== cols) continue;
        if (
          offset <= buffer.ybase &&
          !row.isWrapped &&
          !lines.get(offset)?.isWrapped &&
          storeText(row, empty, codes)
        )
          continue;
        row.cleanupMemory();
      }
      if (offset < lines.length) return true;
      // Scrolling can move rows behind the current offset during an idle pass.
      offset = 0;
      return ++pass < 2;
    });
  }, CLEANUP_DELAY_MS);
  timer.unref?.();
  queued.set(terminal, timer);
}

module.exports = { rowStorage, deferCleanup, cancelReflowCleanup };
