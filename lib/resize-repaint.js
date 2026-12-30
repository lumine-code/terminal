const { hasVisibleText, screenTextRows, deferRows } = require("./xterm-render");

// ConPTY and full-screen applications can erase the viewport and redraw it
// over several messages. Let xterm parse immediately (including flow control,
// replies and the application's own DEC 2026 mode). Inserting escape codes at
// PTY chunk boundaries would corrupt an unfinished CSI, OSC or code point.
const MAX_HOLD_MS = 150;
const SHORT_REDRAW_MS = 32;
const IDLE_MS = 250;
const MAX_SETTLE_MS = 1000;

class ResizeRepaint {
  #release;
  #timer;
  #nextCheck = Infinity;
  #deferredRows = false;
  #lastActivity;
  #paintDeadline;
  #deadline;
  #erase;
  #previousRows = 0;
  #shortUntil = Infinity;
  #parsed;
  #input;
  #interactive = false;
  #awaitingParse = false;

  constructor(element, output, finish) {
    this.output = output;
    this.element = element;
    this.terminal = element.terminal;
    this.finish = finish;
    // A redraw can arrive as an erase, a header, and the rest of the
    // screen. Observe the actual CSI, never a partial escape in a PTY chunk.
    this.#erase = this.terminal.parser.registerCsiHandler({ final: "J" }, (params) => {
      if (this.#release && params[0] === 2 && !this.terminal.modes.synchronizedOutputMode)
        this.#previousRows = Math.max(this.#previousRows, screenTextRows(this.terminal));
      return false;
    });
    this.#parsed = this.terminal.onWriteParsed(() => {
      if (!this.#release) return;
      this.#awaitingParse = this.output.hasBacklog;
      this.#lastActivity = performance.now();
      if (!this.#awaitingParse && this.#previousRows > 1 && !this.#interactive) {
        const rows = screenTextRows(this.terminal);
        // Allow a genuinely shorter screen through after a bounded grace
        // period. Never postpone this deadline on subsequent fragments.
        if (rows > 0 && rows < this.#previousRows) {
          this.#shortUntil = Math.min(this.#shortUntil, this.#lastActivity + SHORT_REDRAW_MS);
          this.#schedule(this.#shortUntil);
        } else this.#shortUntil = Infinity;
      }
      if ((!this.#interactive && !this.#deferredRows) || this.isIncomplete()) return;
      if (this.#interactive) this.finish();
      // A late parser callback may have no dirty rows of its own.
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
    if (this.#release && !this.isIncomplete()) this.finish();
  };

  // A second resize would clear the canvas and force the held erase to
  // become visible. Wait until there is text again or the hold expires.
  isIncomplete() {
    return Boolean(
      this.#release &&
      (this.#awaitingParse ||
        (!this.#interactive && this.#shortUntil !== Infinity) ||
        !hasVisibleText(this.terminal)),
    );
  }

  restart() {
    this.#interactive = false;
    this.#lastActivity = performance.now();
    this.#deadline = this.#lastActivity + MAX_SETTLE_MS;
    if (!this.#release) this.#schedule(this.#lastActivity + IDLE_MS);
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
    this.#previousRows = 0;
    this.#shortUntil = Infinity;
    this.#release = deferRows(this.terminal, () => {
      this.#deferredRows = this.isIncomplete();
      if (this.#deferredRows) return false;
      this.#release = undefined;
      return true;
    });
    this.#paintDeadline = this.#lastActivity + MAX_HOLD_MS;
    this.#schedule(Math.min(this.#deadline, this.#paintDeadline));
  }

  // Timers bound incomplete redraws and clean up idle sessions. The
  // normal path presents a drained update in xterm's own paint slot.
  #schedule(at) {
    if (this.#nextCheck <= at) return;
    this.#nextCheck = at;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#check(), at - performance.now());
  }

  #check() {
    this.#nextCheck = Infinity;
    const now = performance.now();
    const end = Math.min(this.#deadline, this.#lastActivity + IDLE_MS);
    if (now >= end) return this.finish();
    if (now >= this.#shortUntil) {
      this.#shortUntil = Infinity;
      if (!this.isIncomplete()) this.release();
    }
    if (this.#release && now >= this.#paintDeadline) this.release();
    this.#schedule(this.#release ? Math.min(end, this.#paintDeadline, this.#shortUntil) : end);
  }

  release() {
    this.#deferredRows = false;
    this.#release?.();
    this.#release = undefined;
  }

  dispose() {
    clearTimeout(this.#timer);
    this.element.removeEventListener("wheel", this.interact, true);
    this.element.removeEventListener("pointerdown", this.interact, true);
    this.#erase.dispose();
    this.#input.dispose();
    this.#parsed.dispose();
    this.#parsed = undefined;
    this.release();
  }
}

module.exports = { ResizeRepaint };
