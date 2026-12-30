// The worker shares a single pipe among all sessions. Waiting for the
// renderer to notice a backlog can put megabytes ahead of another shell's
// first echo. Checkpoint each session independently and leave room for a
// second batch while the first acknowledgement is in transit.
const CHECKPOINT = 32 * 1024;
const MAX_IN_FLIGHT = 2;

class PtyFlowControl {
  #size = 0;
  #sent = 0;
  #received = 0;
  #rendererPaused = false;
  #paused = false;

  constructor(pty) {
    this.pty = pty;
  }

  record(payload) {
    // Count UTF-16 units with a minimum charge for small JSON messages.
    this.#size += Math.max(128, payload.length);
    if (this.#size < CHECKPOINT) return;
    this.#size = 0;
    const checkpoint = ++this.#sent;
    this.#sync();
    return checkpoint;
  }

  acknowledge(checkpoint) {
    if (
      !Number.isSafeInteger(checkpoint) ||
      checkpoint <= this.#received ||
      checkpoint > this.#sent
    )
      return;
    this.#received = checkpoint;
    this.#sync();
  }

  setPaused(paused) {
    this.#rendererPaused = paused;
    this.#sync();
  }

  #sync() {
    const paused = this.#rendererPaused || this.#sent - this.#received >= MAX_IN_FLIGHT;
    if (this.#paused === paused) return;
    this.#paused = paused;
    if (paused) this.pty.pause();
    else this.pty.resume();
  }
}

module.exports = { PtyFlowControl };
