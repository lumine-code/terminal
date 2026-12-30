// ConPTY and full-screen applications can erase the viewport and redraw it
// over several messages. Let xterm parse immediately (including flow control,
// replies and the application's own DEC 2026 mode). Inserting escape codes at
// PTY chunk boundaries would corrupt an unfinished CSI, OSC or code point.
const PAINT_INTERVAL_MS = 35;
const MAX_HOLD_MS = 150;
const IDLE_MS = 250;
const MAX_SETTLE_MS = 1000;

function hasVisibleText(terminal) {
  // Use the same trimmed length as translateToString(true) without
  // constructing a string or a public wrapper for each inspected row.
  const { lines, ydisp } = terminal._core.buffer;
  const end = Math.min(lines.length, ydisp + terminal.rows);
  for (let row = ydisp; row < end; row++) {
    if (lines.get(row).getTrimmedLength()) return true;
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
  #paintAfter;
  #paintDeadline;
  #deadline;
  #parsed;
  #input;
  #syncEnd;
  #completedFrame = false;
  #interactive = false;
  #awaitingParse = false;

  constructor(element, output, finish) {
    this.output = output;
    this.element = element;
    this.terminal = element.terminal;
    this.finish = finish;
    // A synchronized application already tells us where its frame ends.
    // Observe the parsed DEC reset (which may span several PTY writes)
    // and leave xterm in charge of the mode and its normal refresh.
    this.#syncEnd = this.terminal.parser.registerCsiHandler(
      { prefix: "?", final: "l" },
      (params) => {
        if (this.#release && params.includes(2026) && this.terminal.modes.synchronizedOutputMode)
          this.#completedFrame = true;
        return false;
      },
    );
    this.#parsed = this.terminal.onWriteParsed(() => {
      if (!this.#release) return;
      const complete = this.#completedFrame;
      this.#completedFrame = false;
      this.#awaitingParse = this.output.hasBacklog;
      this.#lastActivity = performance.now();
      if (this.#awaitingParse || this.terminal.modes.synchronizedOutputMode) return;
      // The timer can repeatedly land just before a parser turn in a
      // steady stream. Paint as soon as that turn drains instead.
      if (!this.#interactive && !complete && this.#lastActivity < this.#paintAfter) return;
      if (!hasVisibleText(this.terminal)) return;
      if (this.#interactive) this.finish();
      else this.release();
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

  // A second resize would clear the canvas and force the held erase to
  // become visible. Wait until there is text again or the hold expires.
  isIncomplete() {
    return Boolean(this.#release && (this.#awaitingParse || !hasVisibleText(this.terminal)));
  }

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
    this.#paintAfter = this.#lastActivity + PAINT_INTERVAL_MS;
    this.#paintDeadline = this.#lastActivity + MAX_HOLD_MS;
    this.#schedule(PAINT_INTERVAL_MS);
  }

  // Keep one timer even if thousands of messages arrive before the next
  // frame. The first check is a paint opportunity for a drained stream.
  // Reserve the longer deadline for an erase or a still-queued redraw.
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
    if (now < this.#paintDeadline && this.isIncomplete()) {
      this.#schedule(Math.min(remaining, this.#paintDeadline - now, PAINT_INTERVAL_MS));
      return;
    }
    this.release();
    this.#schedule(remaining);
  }

  release() {
    this.#completedFrame = false;
    this.#release?.();
    this.#release = undefined;
  }

  dispose() {
    clearTimeout(this.#timer);
    this.element.removeEventListener("wheel", this.interact, true);
    this.element.removeEventListener("pointerdown", this.interact, true);
    this.#syncEnd.dispose();
    this.#input.dispose();
    this.#parsed.dispose();
    this.#parsed = undefined;
    this.release();
  }
}

module.exports = { ResizeRepaint };
