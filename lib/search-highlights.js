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
    typeof manager?.createActiveDecoration !== "function" ||
    typeof manager.createHighlightDecorations !== "function" ||
    typeof manager.clearHighlightDecorations !== "function"
  ) {
    throw new Error("Terminal: Unsupported xterm search decoration API.");
  }
  let current;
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
      addon._highlightTimeout.clear();
      current?.dispose();
      current = undefined;
      manager.clearHighlightDecorations();
    },
  };
  return () => current?.flush();
}

class SearchHighlights {
  #matches;
  #active;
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
      terminal.onWriteParsed(this.#schedule),
      terminal.onResize(this.#schedule),
      terminal.buffer.onBufferChange(this.#schedule),
    ];
    this.#schedule();
  }

  select(match) {
    const active = this.#index([match]);
    this.#active = active;
    this.#schedule();
    return {
      match,
      dispose: () => {
        if (this.#active !== active) return;
        this.#active = undefined;
        this.#schedule();
      },
    };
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
        spans.push({ x, width });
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

  flush = () => {
    if (!this.#scheduled) return;
    this.#scheduled = false;
    const buffer = this.terminal.buffer.active;
    const top = buffer.viewportY;
    const end = buffer.type === "normal" ? top + this.terminal.rows : top;
    const retired = [];
    for (const [key, row] of this.#visible) {
      const line = row.marker.line;
      if (
        line >= top &&
        line < end &&
        this.rows.get(line) === key &&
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
      const spans = this.#matches.get(key);
      const active = this.#active?.get(key);
      if (!spans && !active) continue;
      const row = { marker: new HighlightMarker(line), decorations: [], active };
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
