// The xterm 6 circular buffer can return recycled lines outside [0, length).
// The first surviving row may also be a continuation of an evicted row.
// Bound the search addon's view only, so neither the cache nor the backward
// walk can cross the ends of the scrollback.
function searchView(terminal) {
  const active = {
    get baseY() {
      return terminal.buffer.active.baseY;
    },
    get length() {
      return terminal.buffer.active.length;
    },
    getLine(index) {
      const buffer = terminal.buffer.active;
      if (index < 0 || index >= buffer.length) return;
      const line = buffer.getLine(index);
      if (index !== 0 || !line?.isWrapped) return line;
      return Object.create(line, { isWrapped: { value: false } });
    },
  };
  return Object.create(terminal, { buffer: { value: { active } } });
}

// addon-search 0.16 checks a whole logical line, then repeats the same
// forward search recursively from every wrapped row. A failed literal
// search also rules out all later starts in that exact cached line.
function bindSearchLines(terminal, addon) {
  const engine = addon._engine;
  const cache = engine?._lineCache;
  const find = engine?._findInLine;
  if (
    typeof addon._register !== "function" ||
    typeof find !== "function" ||
    typeof cache?.getLineFromCache !== "function" ||
    typeof cache._destroyLinesCache !== "function"
  ) {
    throw new Error("Terminal: Unsupported xterm search line API.");
  }
  const view = searchView(terminal);
  engine._terminal = cache._terminal = view;
  // Never extend the lifetime of a cached line or its query past the
  // addon's own eviction. Only the last failed range can be a continuation.
  const misses = new WeakMap();
  let first = 0;
  let end = 0;
  const invalidate = () => {
    end = 0;
    if (cache._linesCache) cache._destroyLinesCache();
  };
  // Replacing a progress line can leave the cursor in exactly the same
  // position, bypassing the addon's normal cursor and line-feed listeners.
  addon._register(terminal.onWriteParsed(invalidate));
  addon._register(terminal.buffer.onBufferChange(invalidate));

  engine._findInLine = function (term, position, options, reverse) {
    if (reverse) return find.call(this, term, position, options, reverse);
    const literal = !options?.regex && !options?.wholeWord;
    const { startRow, startCol } = position;
    if (literal && startRow >= first && startRow < end) {
      const miss = misses.get(cache.getLineFromCache(first));
      if (
        miss &&
        miss.term === term &&
        miss.caseSensitive === options?.caseSensitive &&
        (startRow - first) * terminal.cols + startCol >= miss.col
      )
        return;
    }
    while (position.startRow > 0 && view.buffer.active.getLine(position.startRow)?.isWrapped) {
      position.startRow--;
      position.startCol += terminal.cols;
    }
    const result = find.call(this, term, position, options, reverse);
    if (!result && literal) {
      const row = position.startRow;
      const entry = cache.getLineFromCache(row);
      const count = entry?.[1].length;
      if (count > 1) {
        first = row;
        end = row + count;
        misses.set(entry, { col: position.startCol, term, caseSensitive: options?.caseSensitive });
      }
    }
    return result;
  };
}

module.exports = { bindSearchLines };
