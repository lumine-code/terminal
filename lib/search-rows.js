const { logicalPosition, logicalTail, rowWidth } = require("./terminal-view-state");

// xterm returns physical positions. Keep the corresponding logical offsets
// so a width change can move visible matches before the delayed rescan.
class SearchRows {
  #wrapped = new WeakMap();
  #before = new WeakMap();
  #projected;
  #cols;
  #original = new WeakMap();
  spans = this.#original;

  constructor(terminal, rows, results) {
    this.rows = rows;
    const { lines } = terminal._core.buffers.normal;
    const cols = terminal.cols;
    this.#cols = cols;
    let previous;
    for (const result of results) {
      if (result.row >= lines.length) continue;
      // A single-row match already has the logical offsets we need.
      // Only wrapped lines require a second index.
      if (
        !lines.get(result.row).isWrapped &&
        (result.row + 1 >= lines.length || !lines.get(result.row + 1).isWrapped)
      ) {
        this.#add(lines, result.row, result.col, result.size, result);
        continue;
      }
      if (previous?.row !== result.row) {
        previous = { row: result.row, ...logicalPosition(lines, cols, result.row, 0, previous) };
      }
      const key = rows.ensure(previous.first);
      let matches = this.#wrapped.get(key);
      if (!matches) {
        this.#wrapped.set(key, (matches = []));
        // A full scrollback can drop the head of a long wrapped line.
        // Its next hard break still identifies the surviving suffix.
        const tail = logicalTail(lines, cols, result.row);
        if (tail.after < lines.length) {
          this.#before.set(rows.ensure(tail.after), {
            matches,
            width: previous.offset + tail.width,
          });
        }
      }
      const start = previous.offset + result.col;
      let end = start;
      let x = result.col;
      let remaining = result.size;
      for (let row = result.row; remaining > 0 && row < lines.length; row++) {
        const width = Math.min(remaining, cols - x);
        if (width <= 0) break;
        // Don't include a null cell left by a wide glyph at a wrap.
        const cells = remaining > width ? rowWidth(lines, row, cols) - x : width;
        this.#add(lines, row, x, cells, result);
        end += cells;
        remaining -= width;
        x = 0;
      }
      matches.push({ x: start, width: end - start, result });
    }
  }

  #add(lines, row, x, width, result) {
    if (width <= 0) return;
    const key = this.rows.ensure(row);
    let spans = this.spans.get(key);
    if (!spans) this.spans.set(key, (spans = []));
    const text =
      width === result.size ? result.term : lines.get(row).translateToString(false, x, x + width);
    spans.push({ x, width, text: text.toLowerCase(), result });
  }

  #matchesAt(row) {
    const key = this.rows.get(row);
    return this.#wrapped.get(key) ?? this.#original.get(key);
  }

  project(terminal, top, end) {
    const cols = terminal.cols;
    if (cols !== this.#cols) {
      this.#cols = cols;
      this.spans = new WeakMap();
      this.#projected = new WeakSet();
    }
    // Ordinary scrolling needs no line walks or text reads.
    if (!this.#projected || top >= end) return;
    const { lines } = terminal._core.buffers.normal;
    let { first, offset } = logicalPosition(lines, cols, top);
    let matches = this.#matchesAt(first);
    if (first === 0 && lines.get(0).isWrapped) {
      const tail = logicalTail(lines, cols, top);
      const old = tail.after < lines.length && this.#before.get(this.rows.get(tail.after));
      if (old) {
        matches = old.matches;
        offset = old.width - tail.width;
      }
    }
    for (let row = top; row < end; row++) {
      if (row !== top && !lines.get(row).isWrapped) {
        matches = this.#matchesAt(row);
        offset = 0;
      }
      if (!matches) continue;
      const width = rowWidth(lines, row, cols);
      const key = this.rows.ensure(row);
      if (!this.#projected.has(key)) {
        this.#projected.add(key);
        for (const match of matches) {
          if (match.x >= offset + width) break;
          if (match.x + match.width <= offset) continue;
          const x = Math.max(0, match.x - offset);
          const right = Math.min(width, match.x + match.width - offset);
          this.#add(lines, row, x, right - x, match.result);
        }
      }
      offset += width;
    }
  }
}

module.exports = SearchRows;
