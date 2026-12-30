const { compactText } = require("./compact-history");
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

// In a plain, unwrapped row each cell maps to one UTF-16 code unit.
// Build one flat string per cached row instead of a chain of character
// concatenations. Let the addon handle all complex cell mappings.
function bindSimpleRows(terminal, engine, cache) {
  const translate = cache.translateBufferLineToStringWithWrap;
  const offset = engine._bufferColsToStringOffset;
  const simpleOffsets = Object.freeze([0]);
  const codes = [];
  cache.translateBufferLineToStringWithWrap = function (row, trim) {
    const lines = terminal._core.buffer.lines;
    const line = row >= 0 && row < lines.length && lines.get(row);
    if (
      !line ||
      line.length !== terminal.cols ||
      line.length > 4096 ||
      (row + 1 < lines.length && lines.get(row + 1).isWrapped)
    )
      return translate.call(this, row, trim);

    const text = line[compactText];
    if (text !== undefined) return [trim ? text : text.padEnd(line.length), simpleOffsets];
    let end = 0;
    for (let col = 0; col < line.length; col++) {
      if (line.getWidth(col) !== 1 || line.isCombined(col)) return translate.call(this, row, trim);
      const code = line.getCodePoint(col);
      if (code > 0xffff) return translate.call(this, row, trim);
      if (code) end = col + 1;
      codes[col] = code || 32;
    }
    codes.length = trim ? end : line.length;
    return [String.fromCharCode(...codes), simpleOffsets];
  };

  engine._bufferColsToStringOffset = function (row, cols) {
    if (!cols) return 0;
    // A reverse scan otherwise allocates a public cell for every column.
    if (cache.getLineFromCache(row)?.[1] === simpleOffsets)
      return Math.min(terminal.cols, Math.max(0, cols));
    return offset.call(this, row, cols);
  };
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
    typeof cache._destroyLinesCache !== "function" ||
    typeof cache.translateBufferLineToStringWithWrap !== "function" ||
    typeof engine._bufferColsToStringOffset !== "function"
  ) {
    throw new Error("Terminal: Unsupported xterm search line API.");
  }
  const view = searchView(terminal);
  engine._terminal = cache._terminal = view;
  bindSimpleRows(terminal, engine, cache);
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
