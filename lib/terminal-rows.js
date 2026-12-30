// A BufferLine keeps its identity when xterm 6 wraps, moves or trims the
// lines around it. Native markers instead listen individually to every trim
// and can drift when narrowing a full buffer drops some inserted rows.
// getLine() creates a new API wrapper per access, so use the backing rows
// here. Each consumer owns a WeakMap keyed by the returned tokens, never
// by the buffer itself. A recycled row must get a fresh token.
class TerminalRows {
  #terminal;
  #buffer;
  #tokens = new WeakMap();
  #restore = [];
  #subscription;

  constructor(terminal) {
    this.#terminal = terminal;
    this.#subscription = terminal.buffer.onBufferChange(() => {
      if (this.#buffer && this.#buffer !== terminal._core.buffers.normal) this.#unbind();
    });
  }

  get(row) {
    return this.#buffer && this.#tokens.get(this.#buffer.lines.get(row));
  }

  ensure(row) {
    if (!this.#buffer) this.#bind(this.#terminal._core.buffers.normal);
    const line = this.#buffer.lines.get(row);
    let token = this.#tokens.get(line);
    if (!token) this.#tokens.set(line, (token = {}));
    return token;
  }

  // Scope the compatibility hooks to this normal buffer. A hard terminal
  // reset replaces it, whereas the alternate screen merely covers it.
  #bind(buffer) {
    const { lines } = buffer;
    const { recycle } = lines;
    const { clearMarkers, clearAllMarkers } = buffer;
    if (
      ![lines.get, recycle, clearMarkers, clearAllMarkers].every(
        (method) => typeof method === "function",
      )
    ) {
      throw new Error("Terminal: Unsupported xterm buffer row API.");
    }
    this.#buffer = buffer;
    this.#wrap(lines, "recycle", () => {
      const line = recycle.call(lines);
      this.#tokens.delete(line);
      return line;
    });
    this.#wrap(buffer, "clearMarkers", (row) => {
      this.#tokens.delete(lines.get(row));
      return clearMarkers.call(buffer, row);
    });
    this.#wrap(buffer, "clearAllMarkers", () => {
      this.#tokens = new WeakMap();
      return clearAllMarkers.call(buffer);
    });
  }

  #wrap(owner, name, method) {
    const previous = Object.getOwnPropertyDescriptor(owner, name);
    owner[name] = method;
    this.#restore.push(() => {
      if (owner[name] !== method) return;
      if (previous) Object.defineProperty(owner, name, previous);
      else delete owner[name];
    });
  }

  #unbind() {
    for (const restore of this.#restore) restore();
    this.#restore.length = 0;
    this.#buffer = undefined;
    this.#tokens = new WeakMap();
  }

  dispose() {
    this.#subscription.dispose();
    this.#unbind();
  }
}

module.exports = TerminalRows;
