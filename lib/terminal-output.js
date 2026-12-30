// xterm checks its parser time budget between writes, never inside one.
// Count UTF-16 code units, the same units its string input queue measures.
const WRITE_SIZE = 8192;
// Bound a parser turn independently of the PTY high water mark. Refilling
// inside xterm's write callback extends that same turn, starving input in
// other tabs. Schedule the next window only after this one has drained.
const PARSE_WINDOW = 32 * 1024;
const MAX_SMALL_WRITES = 128;
const PAUSE_AT = 128 * 1024;
const RESUME_AT = 32 * 1024;

// One writer per PTY. Parsing continues while the tab is hidden, when xterm
// may skip all render events. A write callback acknowledges parsing directly.
class TerminalOutput {
  #pending = 0;
  #buffered = 0;
  #waiting = false;
  #defer;
  #unacknowledged = 0;
  #smallWrites = 0;
  #paused = false;
  #backlog = [];
  #head = 0;
  #disposed = false;

  constructor(terminal, pty, defer = setImmediate) {
    this.#defer = defer;
    this.terminal = terminal;
    this.pty = pty;
  }

  // onWriteParsed can fire between slices of one PTY message. At that
  // point there may be more writes waiting here or inside xterm.
  get hasBacklog() {
    return (
      this.#waiting || this.#pending > 0 || this.terminal._core?._writeBuffer?._pendingData > 0
    );
  }

  write(data) {
    if (this.#disposed || !data.length) return;
    this.#buffered += data.length;
    if (!this.#paused && this.#buffered >= PAUSE_AT) {
      this.#paused = true;
      if (!this.pty.destroyed) this.pty.pause();
    }
    if (!this.#waiting && !this.#backlog.length && data.length <= WRITE_SIZE)
      return this.#send(data);
    // Join only output already waiting its turn. A stream of tiny writes
    // should not become thousands of parser calls in a single batch.
    const last = this.#backlog.length - 1;
    if (last >= this.#head && this.#backlog[last].length + data.length <= WRITE_SIZE) {
      this.#backlog[last] += data;
    } else {
      this.#backlog.push(data);
    }
    if (!this.#waiting && last < 0) this.#pump();
  }

  // A single redraw can already exceed xterm's discard limit before the
  // producer sees pause(). Keep the original chunks and feed a bounded
  // window into xterm, releasing consumed references without shifting.
  #pump() {
    while (this.#head < this.#backlog.length && !this.#waiting) {
      const text = this.#backlog[this.#head];
      if (text.length > WRITE_SIZE) this.#backlog[this.#head] = text.slice(WRITE_SIZE);
      else this.#backlog[this.#head++] = undefined;
      this.#send(text.slice(0, WRITE_SIZE));
    }
    if (this.#head === this.#backlog.length) {
      this.#backlog.length = 0;
      this.#head = 0;
    } else if (this.#head >= 128 && this.#head * 2 >= this.#backlog.length) {
      // A sustained producer may refill the queue before it ever empties.
      this.#backlog = this.#backlog.slice(this.#head);
      this.#head = 0;
    }
  }

  #send(part) {
    // Ordinary prompt output needs no per-message callback. The next
    // checkpoint also acknowledges all earlier writes in FIFO order.
    this.#unacknowledged += part.length;
    const fragmented = ++this.#smallWrites >= MAX_SMALL_WRITES;
    if (!fragmented && this.#unacknowledged < WRITE_SIZE) {
      this.terminal.write(part);
      return;
    }

    const length = this.#unacknowledged;
    this.#unacknowledged = 0;
    this.#smallWrites = 0;
    this.#pending += length;
    if (fragmented || this.#pending >= PARSE_WINDOW) this.#waiting = true;
    this.terminal.write(part, () => {
      if (this.#disposed) return;
      this.#pending -= length;
      this.#buffered -= length;
      if (this.#paused && this.#buffered <= RESUME_AT) {
        this.#paused = false;
        if (!this.pty.destroyed) this.pty.resume();
      }
      if (!this.#waiting || this.#pending) return;
      if (this.#backlog.length) this.#defer(this.#continue);
      else this.#waiting = false;
    });
  }

  #continue = () => {
    if (this.#disposed) return;
    this.#waiting = false;
    this.#pump();
  };

  dispose() {
    this.#disposed = true;
    this.#backlog.length = 0;
  }
}

module.exports = { TerminalOutput };
