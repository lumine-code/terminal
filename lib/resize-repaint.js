// ConPTY and full-screen applications can erase the viewport and redraw it
// over several messages. Let xterm parse immediately (including flow control,
// replies and the application's own DEC 2026 mode). Inserting escape codes at
// PTY chunk boundaries would corrupt an unfinished CSI, OSC or code point.
const QUIET_MS = 35;
const MAX_HOLD_MS = 150;
const IDLE_MS = 250;
const MAX_SETTLE_MS = 1000;

function hasVisibleText(terminal) {
  const buffer = terminal.buffer.active;
  const end = buffer.viewportY + terminal.rows;
  for (let row = buffer.viewportY; row < end; row++) {
    if (buffer.getLine(row)?.translateToString(true)) return true;
  }
  return false;
}

// Only defer the row callback on xterm 6's render debouncer. Its other frame
// callbacks (viewport geometry, scrolling) must still run. Replay the union
// through refresh() so xterm retains control of visibility and synchronized
// output. A renderer without this hook simply paints normally.
function deferRows(terminal) {
  const debouncer = terminal._core?._renderService?._renderDebouncer;
  const render = debouncer?._renderCallback;
  if (typeof render !== "function") return;
  let first = Infinity;
  let last = -1;
  function collect(start, end) {
    first = Math.min(first, start);
    last = Math.max(last, end);
  }
  debouncer._renderCallback = collect;
  return () => {
    if (debouncer._renderCallback !== collect) return;
    debouncer._renderCallback = render;
    if (last >= first) terminal.refresh(first, last);
  };
}

class ResizeRepaint {
  #release;
  #timer;
  #lastActivity;
  #paintDeadline;
  #deadline;
  #parsed;
  #input;
  #interactive = false;
  #awaitingParse = false;

  constructor(element, finish) {
    this.element = element;
    this.terminal = element.terminal;
    this.finish = finish;
    this.#parsed = this.terminal.onWriteParsed(() => {
      if (!this.#release) return;
      this.#awaitingParse = false;
      this.#lastActivity = performance.now();
      if (this.#interactive && hasVisibleText(this.terminal)) this.finish();
    });
    // xterm 6 distinguishes input (including paste and IME) from protocol
    // replies and focus reports. A reply must not expose a partial redraw.
    this.#input = this.terminal._core.coreService.onUserInput(this.interact);
    element.addEventListener("wheel", this.interact, { capture: true, passive: true });
    element.addEventListener("pointerdown", this.interact, true);
    this.restart();
  }

  // Stop batching as soon as the user has something to interact with.
  // If ConPTY just erased the screen, keep the old frame until the first
  // nonempty parser turn or the existing paint deadline.
  interact = () => {
    this.#interactive = true;
    if (this.#release && !this.#awaitingParse && hasVisibleText(this.terminal)) this.finish();
  };

  restart() {
    this.#interactive = false;
    this.#lastActivity = performance.now();
    this.#deadline = this.#lastActivity + MAX_SETTLE_MS;
    if (!this.#release) this.#schedule(IDLE_MS);
  }

  beforeWrite() {
    // The old buffer can still look complete while an erase is queued.
    this.#awaitingParse = true;
    this.#lastActivity = performance.now();
    if (this.#release) return;
    // A resize or the previous burst may already have queued a frame.
    // Present it before holding the next one, even under continuous output.
    this.element.flushXtermRender();
    if (!this.#parsed || this.#release) return;
    this.#release = deferRows(this.terminal);
    this.#paintDeadline = this.#lastActivity + MAX_HOLD_MS;
    this.#schedule(QUIET_MS);
  }

  // Keep one timer even if thousands of messages arrive before the next
  // frame. Check for an erase-only frame once the parser has been quiet.
  #schedule(delay) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#check(), delay);
  }

  #check() {
    const now = performance.now();
    const remaining = Math.min(this.#deadline, this.#lastActivity + IDLE_MS) - now;
    if (remaining <= 0) {
      this.finish();
      return;
    }
    if (this.#release && now < this.#paintDeadline) {
      const quiet = this.#lastActivity + QUIET_MS - now;
      if (quiet > 0 || this.#awaitingParse || !hasVisibleText(this.terminal)) {
        this.#schedule(
          Math.min(remaining, this.#paintDeadline - now, quiet > 0 ? quiet : QUIET_MS),
        );
        return;
      }
    }
    this.release();
    this.#schedule(remaining);
  }

  release() {
    this.#release?.();
    this.#release = undefined;
  }

  dispose() {
    clearTimeout(this.#timer);
    this.element.removeEventListener("wheel", this.interact, true);
    this.element.removeEventListener("pointerdown", this.interact, true);
    this.#input.dispose();
    this.#parsed.dispose();
    this.#parsed = undefined;
    this.release();
  }
}

module.exports = { ResizeRepaint };
