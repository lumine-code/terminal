// xterm checks its parser time budget between writes, never inside one.
// Count UTF-16 code units, the same units its string input queue measures.
const WRITE_SIZE = 8192;
const PAUSE_AT = 128 * 1024;
const RESUME_AT = 32 * 1024;

// One writer per PTY. Parsing continues while the tab is hidden, when xterm
// may skip all render events. A write callback acknowledges parsing directly.
class TerminalOutput {
  #pending = 0;
  #unacknowledged = 0;
  #paused = false;
  #backlog = [];
  #head = 0;
  #disposed = false;

  constructor(terminal, pty) {
    this.terminal = terminal;
    this.pty = pty;
  }

  write(data) {
    if (this.#disposed || !data.length) return;
    if (!this.#paused && data.length <= WRITE_SIZE) return this.#send(data);
    this.#backlog.push(data);
    if (!this.#paused) this.#pump();
  }

  writeBatch(chunks) {
    let length = 0;
    for (const chunk of chunks) {
      length += chunk.length;
      if (length > WRITE_SIZE) {
        for (const text of chunks) this.write(text);
        return;
      }
    }
    this.write(chunks.join(""));
  }

  // A single redraw can already exceed xterm's discard limit before the
  // producer sees pause(). Keep the original chunks and feed a bounded
  // window into xterm, releasing consumed references without shifting.
  #pump() {
    while (this.#head < this.#backlog.length && this.#pending < PAUSE_AT) {
      const text = this.#backlog[this.#head];
      if (text.length > WRITE_SIZE) this.#backlog[this.#head] = text.slice(WRITE_SIZE);
      else this.#backlog[this.#head++] = undefined;
      this.#send(text.slice(0, WRITE_SIZE));
    }
    if (this.#head === this.#backlog.length) {
      this.#backlog.length = 0;
      this.#head = 0;
    }
  }

  #send(part) {
    // Ordinary prompt output needs no per-message callback. The next
    // checkpoint also acknowledges all earlier writes in FIFO order.
    this.#unacknowledged += part.length;
    if (this.#unacknowledged < WRITE_SIZE) {
      this.terminal.write(part);
      return;
    }

    const length = this.#unacknowledged;
    this.#unacknowledged = 0;
    this.#pending += length;
    if (!this.#paused && this.#pending >= PAUSE_AT) {
      this.#paused = true;
      if (!this.pty.destroyed) this.pty.pause();
    }
    this.terminal.write(part, () => {
      this.#pending -= length;
      if (this.#disposed || !this.#paused || this.#pending > RESUME_AT) return;
      this.#pump();
      if (this.#pending > RESUME_AT) return;
      this.#paused = false;
      if (!this.pty.destroyed) this.pty.resume();
    });
  }

  dispose() {
    this.#disposed = true;
    this.#backlog.length = 0;
  }
}

module.exports = { TerminalOutput };
