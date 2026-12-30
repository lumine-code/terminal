// xterm 6 stores three words per cell. Allocate disjoint views in small
// batches rather than one ArrayBuffer per line on large width changes.
const WORDS = 3;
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

function rowStorage(buffer, cols) {
  const Line = buffer.lines.get(0).constructor;
  const stride = cols * WORDS;
  const count = Math.max(1, Math.floor(BATCH_BYTES / (4 * stride)));
  const empty = buffer.getNullCell();
  const blank = new Line(cols, empty)._data;
  let batch,
    next = count;
  let padding = blank;
  function pad(data, cells) {
    if (cells === cols) return;
    const start = cells * WORDS;
    // Logs often have the same length for many successive rows.
    if (padding.length !== stride - start) padding = blank.subarray(start);
    data.set(padding, start);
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

  return {
    continuation(cells) {
      const row = new Line(0, empty, true);
      row._data = allocate(row);
      row.length = cols;
      pad(row._data, cells);
      return row;
    },
    // width includes any cells the merge will write immediately.
    grow(row, width) {
      const old = row._data;
      const capacity = capacities.get(old.buffer) ?? old.buffer.byteLength / (4 * WORDS);
      if (capacity >= cols) {
        row._data = new Uint32Array(old.buffer, old.byteOffset, stride);
      } else {
        row._data = allocate(row);
        row._data.set(old);
      }
      pad(row._data, width);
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
    queue.enqueue(task);
  }, CLEANUP_DELAY_MS);
  timer.unref?.();
  queued.set(terminal, timer);
}

module.exports = { rowStorage, deferCleanup, cancelReflowCleanup };
