const { Emitter } = require("lumine");

// A highlight belongs to one physical row. Keep its key stable until
// the whole batch has left xterm's sorted decoration list, including
// during an erase in reverse row order. Native markers set line to -1
// before notifying decorations.
class HighlightMarker {
  static #nextId = -1;
  #emitter = new Emitter();
  id = HighlightMarker.#nextId--;
  isDisposed = false;

  constructor(line) {
    this.line = line;
  }

  onDispose(callback) {
    return this.#emitter.on("dispose", callback);
  }

  dispose() {
    this.isDisposed = true;
    this.line = -1;
    this.#emitter.emit("dispose");
    this.#emitter.dispose();
  }
}

// @xterm/addon-search 0.16 mounts an inactive decoration for every match
// and keeps the DOM of all previously visited results. Keep the addon's
// matching, count and navigation. Lumine's overview marks are transparent,
// so only visible matches need a native decoration.
function bindSearchHighlights(terminal, addon, rows) {
  const manager = addon._decorationManager;
  if (
    typeof addon._highlightTimeout?.clear !== "function" ||
    typeof addon._updateMatches !== "function" ||
    typeof addon._highlightAllMatches !== "function" ||
    typeof addon._fireResults !== "function" ||
    typeof addon._state?.clearCachedTerm !== "function" ||
    typeof manager?.createActiveDecoration !== "function" ||
    typeof manager.createHighlightDecorations !== "function" ||
    typeof manager.clearHighlightDecorations !== "function"
  ) {
    throw new Error("Terminal: Unsupported xterm search decoration API.");
  }
  let current;
  let deferred = false;
  const paused = () => terminal._core._renderService?._isPaused;
  // xterm normally re-runs findPrevious after 200 ms of quiet. That path
  // clears the selection even when the user has selected different text.
  // Refresh just the result list in that case. Defer a covered tab's scan
  // until its first visible layout, including writes that found no matches.
  function refresh() {
    const { cachedSearchTerm: term, lastSearchOptions: options } = addon._state;
    if (!term || !options?.decorations) return;
    if (paused()) {
      deferred = true;
      return;
    }
    deferred = false;
    if (!current?.ownsSelection()) {
      addon._highlightAllMatches(term, options);
      addon._fireResults(options);
    } else {
      addon._state.clearCachedTerm();
      addon.findPrevious(term, { ...options, incremental: true }, { noScroll: true });
    }
  }

  addon._updateMatches = () => {
    addon._highlightTimeout.clear();
    if (!addon._state.cachedSearchTerm || !addon._state.lastSearchOptions?.decorations) return;
    if (paused()) {
      deferred = true;
      return;
    }
    const timer = setTimeout(refresh, 200);
    addon._highlightTimeout.value = { dispose: () => clearTimeout(timer) };
  };

  addon._decorationManager = {
    createActiveDecoration(match, options) {
      if (!current || terminal.buffer.active.type !== "normal") {
        return manager.createActiveDecoration(match, options);
      }
      return current.select(match);
    },
    createHighlightDecorations(results, options) {
      this.clearHighlightDecorations();
      if (terminal.buffer.active.type !== "normal") {
        manager.createHighlightDecorations(results, options);
      } else if (results.length) {
        current = new SearchHighlights(terminal, rows, results, options);
      }
    },
    clearHighlightDecorations() {
      // The addon leaves a pending output refresh behind when Find closes.
      // It can clear a newer selection or rescan a replacement query.
      deferred = false;
      addon._highlightTimeout.clear();
      current?.dispose();
      current = undefined;
      manager.clearHighlightDecorations();
    },
  };
  function flush() {
    if (paused()) return;
    if (deferred) refresh();
    current?.flush();
  }
  // An offscreen window may regain intersection without changing size.
  addon._register(terminal.onRender(flush));
  return flush;
}

class SearchHighlights {
  #matches;
  #active;
  #selection;
  #validate = false;
  #invalid = new WeakSet();
  #visible = new Map();
  #scheduled = false;
  #subscriptions;

  constructor(terminal, rows, results, options) {
    this.terminal = terminal;
    this.rows = rows;
    this.options = options;
    this.#matches = this.#index(results);
    this.#subscriptions = [
      terminal.onScroll(this.#schedule),
      terminal.onWriteParsed(() => {
        this.#validate = true;
        this.#schedule();
      }),
      terminal.onResize(this.#schedule),
      terminal.buffer.onBufferChange(this.#schedule),
    ];
    this.#schedule();
  }

  select(match) {
    const active = this.#index([match]);
    this.#active = active;
    this.#selection = this.terminal.getSelectionPosition();
    this.#schedule();
    return {
      match,
      dispose: () => {
        if (this.#active !== active) return;
        this.#active = undefined;
        this.#selection = undefined;
        this.#schedule();
      },
    };
  }

  ownsSelection() {
    const expected = this.#selection;
    const selection = this.terminal.getSelectionPosition();
    return (
      expected &&
      selection &&
      expected.start.x === selection.start.x &&
      expected.start.y === selection.start.y &&
      expected.end.x === selection.end.x &&
      expected.end.y === selection.end.y
    );
  }

  #index(results) {
    const matches = new WeakMap();
    const length = this.terminal.buffer.normal.length;
    const cols = this.terminal.cols;
    for (const result of results) {
      let x = result.col;
      let remaining = result.size;
      for (let line = result.row; remaining > 0 && line < length; line++) {
        const width = Math.min(remaining, cols - x);
        if (width <= 0) break;
        const key = this.rows.ensure(line);
        let spans = matches.get(key);
        if (!spans) matches.set(key, (spans = []));
        // For wrapped or wide text, columns need not equal string offsets.
        const text =
          width === result.size
            ? result.term
            : this.terminal.buffer.normal.getLine(line).translateToString(false, x, x + width);
        spans.push({ x, width, text: text.toLowerCase(), result });
        x = 0;
        remaining -= width;
      }
    }
    return matches;
  }

  // A single parser turn can scroll thousands of times. Use the final
  // position before paint, including any reveal by the search itself.
  #schedule = () => {
    if (this.#scheduled || !this.#subscriptions) return;
    this.#scheduled = true;
    queueMicrotask(this.flush);
  };

  // Progress output can replace text in place without moving the cursor
  // or changing a row's identity. Retire only the overwritten spans while
  // the full scan is pending. Other matches on the same row stay visible.
  #validateRow(key, line) {
    const bufferLine = this.terminal.buffer.normal.getLine(line);
    const valid = ({ x, width, text }) =>
      bufferLine?.translateToString(false, x, x + width).toLowerCase() === text;
    for (const span of this.#matches.get(key) ?? []) {
      if (!valid(span)) this.#invalid.add(span.result);
    }
    const active = this.#active?.get(key);
    if (active && !active.every(valid)) {
      const owned = this.ownsSelection();
      this.#active = undefined;
      this.#selection = undefined;
      if (owned) this.terminal.clearSelection();
    }
  }

  // A later physical row may have invalidated the start of a wrapped
  // match. Check the whole viewport before reconciling its decorations.
  #spans(key) {
    const matches = this.#matches.get(key);
    if (!matches?.some((span) => this.#invalid.has(span.result))) return matches;
    const remaining = matches.filter((span) => !this.#invalid.has(span.result));
    if (remaining.length) {
      this.#matches.set(key, remaining);
      return remaining;
    }
    this.#matches.delete(key);
  }

  flush = () => {
    if (!this.#scheduled || this.terminal._core._renderService?._isPaused) return;
    this.#scheduled = false;
    const buffer = this.terminal.buffer.active;
    const top = buffer.viewportY;
    const end = buffer.type === "normal" ? top + this.terminal.rows : top;
    if (this.#validate) {
      this.#validate = false;
      for (let line = top; line < end; line++) {
        const key = this.rows.get(line);
        if (key && (this.#matches.has(key) || this.#active?.has(key))) this.#validateRow(key, line);
        if (!this.#subscriptions) return;
      }
    }
    const retired = [];
    for (const [key, row] of this.#visible) {
      const line = row.marker.line;
      if (
        line >= top &&
        line < end &&
        this.rows.get(line) === key &&
        this.#spans(key) === row.spans &&
        this.#active?.get(key) === row.active
      )
        continue;
      retired.push(row);
      this.#visible.delete(key);
    }
    this.#retire(retired);
    for (let line = top; line < end; line++) {
      const key = this.rows.get(line);
      if (!key || this.#visible.has(key)) continue;
      const spans = this.#spans(key);
      const active = this.#active?.get(key);
      if (!spans && !active) continue;
      const row = { marker: new HighlightMarker(line), decorations: [], active, spans };
      this.#visible.set(key, row);
      if (spans) this.#decorate(row, spans, this.options.matchBackground, this.options.matchBorder);
      if (active)
        this.#decorate(
          row,
          active,
          this.options.activeMatchBackground,
          this.options.activeMatchBorder,
        );
    }
  };

  #decorate(row, spans, backgroundColor, border) {
    for (const { x, width } of spans) {
      const decoration = this.terminal.registerDecoration({
        marker: row.marker,
        x,
        width,
        backgroundColor,
      });
      if (!decoration) continue;
      decoration.onRender((element) => {
        if (element.classList.contains("xterm-find-result-decoration")) return;
        element.classList.add("xterm-find-result-decoration");
        if (border) element.style.outline = `1px solid ${border}`;
      });
      row.decorations.push(decoration);
    }
  }

  #retire(rows) {
    // xterm batches removals from its sorted list but sets marker.line to
    // -1 immediately. Remove the entire batch before invalidating any keys.
    for (const row of rows) {
      for (const decoration of row.decorations) decoration.dispose();
    }
    for (const row of rows) row.marker.dispose();
  }

  dispose() {
    this.#scheduled = false;
    for (const subscription of this.#subscriptions) subscription.dispose();
    this.#retire([...this.#visible.values()]);
    this.#visible.clear();
  }
}

module.exports = { bindSearchHighlights };
