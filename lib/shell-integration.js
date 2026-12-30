// Shell integration via OSC 133 (the FinalTerm / iTerm2 protocol).
//
// A suitably-configured third-party shell integration may emit these sequences
// to mark command boundaries. Lumine's injected scripts use OSC 633 instead.
// When it does, we mark each command's prompt line, decorate it by exit status,
// and expose prompt-to-prompt navigation.
//
//   OSC 133 ; A ST                   prompt start
//   OSC 133 ; B ST                   prompt end (command input starts)
//   OSC 133 ; C ST                   command output starts
//   OSC 133 ; D [; <exit-code>] ST   command finished
//
// If the shell never emits these sequences this class simply does nothing, so
// it is safe to enable unconditionally.

class ShellIntegration {
  #rows;
  #prompts;
  #screen;
  #current;
  #bars = [];
  #subscriptions;

  constructor(terminal, rows, { enabled = () => true } = {}) {
    this.terminal = terminal;
    this.#rows = rows;
    this.#subscriptions = [
      terminal.parser.registerOscHandler(133, (data) => {
        if (enabled()) {
          const [type, status] = data.split(";", 2);
          if (type === "A") this.startCommand();
          if (type === "D") this.finishCommand(status);
        }
        return true;
      }),
      terminal.onRender(() => this.#render()),
    ];
  }

  startCommand() {
    const buffer = this.terminal.buffer.active;
    if (buffer.type !== "normal") return;
    this.#prompts ??= new WeakMap();
    const row = this.#rows.ensure(buffer.baseY + buffer.cursorY);
    // Redrawn prompts can report more than one start at the same row.
    // Keep an existing status visible until its replacement is complete.
    const command = this.#prompts.get(row) ?? {};
    this.#prompts.set(row, command);
    this.#current = command;
  }

  finishCommand(status) {
    if (!this.#current) return;
    const code = Number.parseInt(status, 10);
    this.#current.failed = Number.isFinite(code) && code !== 0;
    this.#current = undefined;
    // An OSC-only write may arrive while the user is looking at history.
    // Request one row to schedule a paint even if the cursor is off screen.
    if (this.terminal.buffer.active.viewportY !== this.terminal.buffer.active.baseY) {
      this.terminal.refresh(0, 0);
    }
  }

  // A native decoration per command makes xterm visit the entire history
  // on every paint and keep every previously seen DOM node. Paint only the
  // visible prompt rows, in the same frame as the corresponding text.
  #render() {
    if (!this.#prompts && !this.#bars.length) return;
    const { terminal } = this;
    const buffer = terminal.buffer.active;
    const rows = terminal.rows;
    let used = 0;
    if (this.#prompts && buffer.type === "normal") {
      const top = buffer.viewportY;
      for (let row = 0; row < rows; row++) {
        const command = this.#prompts.get(this.#rows.get(top + row));
        if (command?.failed === undefined) continue;
        const bar = this.#bars[used] ?? this.#createBar();
        used++;
        if (bar.row !== row || bar.rows !== rows) {
          bar.row = row;
          bar.rows = rows;
          bar.element.style.top = `${(row * 100) / rows}%`;
          bar.element.style.height = `${100 / rows}%`;
        }
        if (bar.failed !== command.failed) {
          bar.failed = command.failed;
          bar.element.classList.toggle("terminal-command-decoration--error", command.failed);
        }
      }
    }
    while (this.#bars.length > used) this.#bars.pop().element.remove();
  }

  #createBar() {
    const screen = (this.#screen ??= this.terminal.element.querySelector(".xterm-screen"));
    const element = screen.ownerDocument.createElement("div");
    element.className = "terminal-command-decoration";
    element.setAttribute("aria-hidden", "true");
    screen.appendChild(element);
    const bar = { element, failed: false };
    this.#bars.push(bar);
    return bar;
  }

  scrollToPreviousCommand() {
    this.#navigate(-1);
  }

  scrollToNextCommand() {
    this.#navigate(1);
  }

  #navigate(step) {
    const buffer = this.terminal.buffer.active;
    if (!this.#prompts || buffer.type !== "normal") return;
    const length = buffer.length;
    for (let i = buffer.viewportY + step; i >= 0 && i < length; i += step) {
      const prompt = this.#prompts.get(this.#rows.get(i));
      if (prompt && (prompt.failed !== undefined || prompt === this.#current)) {
        this.terminal.scrollToLine(i);
        return;
      }
    }
  }

  dispose() {
    for (const subscription of this.#subscriptions) subscription.dispose();
    this.#prompts = undefined;
    this.#current = undefined;
    for (const bar of this.#bars) bar.element.remove();
    this.#bars.length = 0;
  }
}

module.exports = ShellIntegration;
module.exports.ShellIntegrationAddon = require("./shell-integration/addon").ShellIntegrationAddon;
module.exports.getShellIntegrationInjection =
  require("./shell-integration/index").getShellIntegrationInjection;
