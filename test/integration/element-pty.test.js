const { describe, beforeEach, it } = require("node:test");
const { FitAddon } = require("@xterm/addon-fit");
const { Pty } = require("../../lib/pty");
const { wait } = require("../helpers");
const { prepareTerminal, createElement, workingDirectory } = require("../element-fixture");
const assert = require("node:assert/strict");

describe("TerminalElement PTY restart and resizing", () => {
  let element, tmpdir, mainModule;
  beforeEach(async (t) => {
    mainModule = await prepareTerminal(t);
    element = await createElement(t);
    tmpdir = workingDirectory();
  });

  async function expectFreshOutput() {
    const { terminal, pty } = element;
    pty.emitter.emit("data", "fresh");
    await new Promise((resolve) => terminal.write("", resolve));
    const buffer = terminal.buffer.active;
    const lines = Array.from({ length: buffer.length }, (_, i) =>
      buffer.getLine(i).translateToString(true),
    );
    assert.equal(lines.join(""), "fresh");
  }

  describe("restartPtyProcess()", () => {
    it("resets after pending parser input and cancels an unfinished escape sequence", async () => {
      const { terminal, pty } = element;
      pty.emitter.emit("data", "old\r\n".repeat(30000));
      await element.restartPtyProcess();
      assert.equal(element.terminal, terminal);
      await expectFreshOutput();
      element.pty.emitter.emit("data", "\x1b]0;unfinished");
      await element.restartPtyProcess();
      await expectFreshOutput();
    });

    it("replaces a stalled parser once and keeps the terminal settings and input route", async (t) => {
      const old = element.terminal;
      old.options.fontSize = 21;
      const started = Promise.withResolvers();
      const stalled = Promise.withResolvers();
      const completed = Promise.withResolvers();
      old.parser.registerOscHandler(1234, () => {
        started.resolve();
        return stalled.promise;
      });
      old.write("\x1b]1234;wait\x07old", completed.resolve);
      await started.promise;
      const launch = t.mock.method(Pty.prototype, "launch");
      try {
        await element.restartPtyProcess();
        assert.equal(launch.mock.callCount(), 1);
        assert.notEqual(element.terminal, old);
        assert.equal(element.terminal.options.fontSize, 21);
        assert.equal(element.querySelectorAll(".xterm").length, 1);
        const write = t.mock.method(element.pty, "write", () => {});
        element.terminal.input("key");
        globalThis.assertCalledWith(write, "key");
      } finally {
        stalled.resolve(true);
      }
      await completed.promise;
      await expectFreshOutput();
    });

    it("cancels a pending restart on destruction even if the old parser never responds", async (t) => {
      const started = Promise.withResolvers();
      t.mock.method(element.terminal, "write", () => started.resolve());
      const launch = t.mock.method(Pty.prototype, "launch");
      const restart = element.restartPtyProcess();
      await started.promise;
      element.destroy();
      await restart;
      assert.equal(launch.mock.callCount(), 0);
    });

    it("retires the old route once before awaiting the replacement directory", async (testContext) => {
      const previous = element.pty;
      const directory = Promise.withResolvers();
      testContext.mock.method(element, "getCwd", () => directory.promise);
      const exited = testContext.mock.method(element.model, "exit", () => {});
      const data = testContext.mock.method(element.model, "handleNewData", () => {});
      const notified = testContext.mock.method(element, "showNotification", () => {});
      const restarting = element.restartPtyProcess();
      // kill is stubbed here, so already queued callbacks still reach their listeners.
      previous.emitter.emit("data", "stale");
      previous.emitter.emit("exit", 0);
      previous.emitter.emit("error", new Error("retired"));
      directory.resolve(tmpdir);
      await restarting;
      assert.equal(exited.mock.callCount(), 0);
      assert.equal(data.mock.callCount(), 0);
      assert.equal(notified.mock.callCount(), 0);
      assert.equal(previous.kill.mock.callCount(), 1);
      assert.notEqual(element.pty, previous);
    });

    it("creates a new pty instance", async () => {
      let oldPty = element.pty;
      await element.restartPtyProcess();
      assert.notEqual(element.pty, oldPty);
    });

    it('sets the "running" flag to true', async () => {
      assert.equal(element.isPtyProcessRunning(), true);
      let promise = element.restartPtyProcess();
      assert.equal(element.isPtyProcessRunning(), false);
      await promise;
      assert.equal(element.isPtyProcessRunning(), true);
    });

    it("coalesces concurrent restarts", async (testContext) => {
      const { promise: cwd, resolve: resolveCwd } = Promise.withResolvers();
      testContext.mock.method(element, "getCwd", () => cwd);

      let first = element.restartPtyProcess();
      let second = element.restartPtyProcess();
      assert.equal(second, first);

      resolveCwd(tmpdir);
      await first;
      assert.equal(element.isPtyProcessRunning(), true);
    });

    it("allows retry after a rejected restart", async (testContext) => {
      const attempt = testContext.mock.method(element, "getCwd", async () => tmpdir);
      attempt.mock.mockImplementationOnce(async () => {
        throw new Error("cwd failed");
      });

      await assert.rejects(
        element.restartPtyProcess(),
        (error) => error instanceof Error && error.message === "cwd failed",
      );
      await element.restartPtyProcess();
      assert.equal(element.isPtyProcessRunning(), true);
    });

    it("does not launch another worker after destruction during an await", async (testContext) => {
      const { promise: cwd, resolve: resolveCwd } = Promise.withResolvers();
      testContext.mock.method(element, "getCwd", () => cwd);
      testContext.mock.method(Pty.prototype, "launch");

      let restarting = element.restartPtyProcess();
      element.destroy();
      resolveCwd(tmpdir);
      await restarting;

      assert.equal(Pty.prototype.launch.mock.callCount(), 0);
      assert.equal(element.isPtyProcessRunning(), false);
    });

    // Left unset, node-pty spawns the shell at 80x30. The shell then writes its
    // first output at a width the terminal does not have, and the refit that
    // follows makes conpty reflow what it just printed — visible as the text
    // flickering the moment it arrives.
    it("spawns the shell at the terminal's fitted container size", async (testContext) => {
      const geometry = { cols: 123, rows: 45 };
      testContext.mock.method(FitAddon.prototype, "proposeDimensions", () => geometry);
      let launched;
      testContext.mock.method(Pty.prototype, "launch", function (options) {
        launched = options;
        this.launched = true;
        return Promise.resolve();
      });

      await element.restartPtyProcess();

      assert.equal(launched.options.cols, geometry.cols);
      assert.equal(launched.options.rows, geometry.rows);
    });

    it("uses the bundled ConPTY on Windows", async (testContext) => {
      Object.defineProperty(process, "platform", { value: "win32" });
      let launched;
      testContext.mock.method(Pty.prototype, "launch", function (options) {
        launched = options;
        this.launched = true;
        return Promise.resolve();
      });

      await element.restartPtyProcess();

      assert.equal(launched.options.useConptyDll, true);
    });

    it("reads the current MCP port for every new and restarted shell", async (testContext) => {
      let ports = [3100, 3101];
      let service = {
        getBridgePortWhenReady: testContext.mock.fn(async () => ports.shift()),
      };
      let serviceDisposable = mainModule.consumeMcpBridge(service);
      let launches = [];
      testContext.mock.method(Pty.prototype, "launch", function (options) {
        launches.push(options);
        this.launched = true;
        return Promise.resolve();
      });

      try {
        let mcpElement = await createElement(testContext, `terminal://mcp-session/`);
        await mcpElement.restartPtyProcess();
      } finally {
        serviceDisposable.dispose();
      }

      assert.equal(service.getBridgePortWhenReady.mock.callCount(), 2);
      assert.equal(launches[0].options.env.LUMINE_BRIDGE_PORT, "3100");
      assert.equal(launches[1].options.env.LUMINE_BRIDGE_PORT, "3101");
      for (let launch of launches) {
        assert.equal(launch.options.env.LUMINE_BRIDGE_HOST, undefined);
        assert.equal(launch.options.env.LUMINE_BRIDGE_TOKEN, undefined);
      }
    });

    it("still launches when the optional MCP bridge cannot provide a port", async (testContext) => {
      let service = {
        getBridgePortWhenReady: testContext.mock.fn(async () => {
          throw new Error("bridge unavailable");
        }),
      };
      let serviceDisposable = mainModule.consumeMcpBridge(service);
      let launched;
      testContext.mock.method(Pty.prototype, "launch", function (options) {
        launched = options;
        this.launched = true;
        return Promise.resolve();
      });

      try {
        await element.restartPtyProcess();
      } finally {
        serviceDisposable.dispose();
      }

      assert.equal(launched.options.env.LUMINE_BRIDGE_PORT, undefined);
      assert.equal(element.isPtyProcessRunning(), true);
    });

    // No spec for a nonexistent shell: `node-pty`'s spawn resolves for a
    // command that does not exist rather than reporting a launch failure, so
    // there is nothing for the element to notice and nothing to notify about.
    // Restoring this needs the failure surfaced by node-pty first.
  });

  // `FitAddon#proposeDimensions` measures the container with `parseInt`, so a
  // pane that is hidden or mid-collapse proposes `{ cols: NaN, rows: NaN }` —
  // its 2×1 clamp is `Math.max`, which passes NaN through. NaN also escapes
  // the changed-geometry guard, because it equals nothing, itself included.
  // Forwarded anyway, JSON flattens it to null in transit, node-pty throws on
  // the non-positive size, and the uncaught exception kills the worker that
  // serves every terminal in the window.
  describe("resizePtyToTerminal()", () => {
    it("does not shrink the shell to the fit addon's minimum during an empty layout", async (t) => {
      const resize = t.mock.method(element.pty, "resize", () => {});
      const host = element.terminal.element.parentElement;
      host.style.cssText = "flex: none; width: 0; height: 0; overflow: hidden";
      await globalThis.waitForFrames(() => host.clientHeight === 0 && host.clientWidth === 0);
      resize.mock.resetCalls();
      element.resizePtyToTerminal();
      assert.equal(resize.mock.callCount(), 0);

      host.style.cssText = "flex: none; width: 613px; height: 271px";
      t.mock.method(FitAddon.prototype, "proposeDimensions", () => ({ cols: 137, rows: 41 }));
      element.resizePtyToTerminal();
      globalThis.assertCalledWith(resize, 137, 41);
    });

    it("does not forward an unmeasurable geometry to the PTY", (testContext) => {
      let resize = testContext.mock.method(element.pty, "resize", () => {});
      const proposeDimensionsResult2 = { cols: NaN, rows: NaN };
      testContext.mock.method(
        FitAddon.prototype,
        "proposeDimensions",
        () => proposeDimensionsResult2,
      );
      element.resizePtyToTerminal();
      assert.equal(resize.mock.callCount(), 0);
    });

    it("forwards a changed geometry", (testContext) => {
      let resize = testContext.mock.method(element.pty, "resize", () => {});
      const proposeDimensionsResult3 = { cols: 123, rows: 45 };
      testContext.mock.method(
        FitAddon.prototype,
        "proposeDimensions",
        () => proposeDimensionsResult3,
      );
      element.resizePtyToTerminal();
      globalThis.assertCalledWith(resize, 123, 45);
    });
  });

  // ConPTY repaints the whole screen after every resize, and that repaint
  // reaches the element as several worker messages: the erase arrives ahead of
  // the redrawn content, so writing each chunk as it landed made the text
  // blink out and back on every reflow. The element instead holds the output
  // that follows a resize and writes it as one batch wrapped in DEC mode 2026
  // (synchronized output), which xterm paints in a single frame.
  describe("resize repaint hold", () => {
    // Shrinks the terminal's geometry so `refitTerminal()` sends a genuine PTY
    // resize. The refit's guards (visibility, a measured content rect) settle
    // asynchronously via observers, so keep trying briefly.
    async function triggerPtyResize(testContext) {
      let resize = testContext.mock.method(element.pty, "resize", () => {});
      element.terminal.options.fontSize += 6;
      for (let i = 0; i < 40 && !resize.mock.callCount(); i++) {
        element.refitTerminal();
        if (!resize.mock.callCount()) await wait(25);
      }
      assert.ok(resize.mock.callCount() > 0);
    }

    it("freezes just the scrollbar thumb while the resize repaint settles", async (t) => {
      const thumb = element.querySelector(
        ".scrollbar.vertical > .slider, .xterm-scrollbar.xterm-vertical > .xterm-slider",
      );
      await window.waitForFrames(() => !element.classList.contains("terminal--resize-settling"));
      thumb.style.height = "42px";
      thumb.style.top = "17px";
      t.mock.method(element.pty, "resize", () => {});
      t.mock.method(FitAddon.prototype, "proposeDimensions", () => ({ cols: 137, rows: 41 }));
      element.resizePtyToTerminal();
      assert.ok(element.classList.contains("terminal--resize-settling"));
      thumb.style.height = "75px";
      thumb.style.top = "33px";
      assert.equal(getComputedStyle(thumb).height, "42px");
      assert.equal(getComputedStyle(thumb).top, "17px");
      for (const name of ["--terminal-frozen-slider-height", "--terminal-frozen-slider-top"])
        assert.equal(getComputedStyle(element.terminal.textarea).getPropertyValue(name), "");
      await window.waitForFrames(() => !element.classList.contains("terminal--resize-settling"));
      assert.equal(getComputedStyle(thumb).height, thumb.style.height);
      assert.equal(getComputedStyle(thumb).top, thumb.style.top);
    });

    it("writes output straight through when no resize is pending", async (testContext) => {
      // Element creation leaves a debounced PTY resize — and so possibly a
      // repaint hold — pending; let both settle before asserting on the
      // direct path.
      await wait(800);
      let write = testContext.mock.method(element.terminal, "write", () => {});
      element.pty.emitter.emit("data", "plain output");
      globalThis.assertCalledWith(write, "plain output");
    });

    it("keeps a held repaint on the old side of the session reset", async (t) => {
      await triggerPtyResize(t);
      element.pty.emitter.emit("data", "old repaint\r\n");
      await element.restartPtyProcess();
      await expectFreshOutput();
    });

    it("batches the output that follows a resize into one synchronized write", async (testContext) => {
      await triggerPtyResize(testContext);
      let write = testContext.mock.method(element.terminal, "write", () => {});

      // The repaint arrives as separate messages: erase first, content later.
      element.pty.emitter.emit("data", "\x1b[2J");
      element.pty.emitter.emit("data", "repainted screen");
      assert.equal(write.mock.callCount(), 0);

      // The batch closes on the first quiet gap in the stream.
      for (let i = 0; i < 40 && !write.mock.callCount(); i++) await wait(25);
      assert.equal(write.mock.callCount(), 1);
      assert.equal(
        write.mock.calls[0].arguments[0],
        "\x1b[?2026h\x1b[2Jrepainted screen\x1b[?2026l",
      );
    });

    it("lets xterm yield inside a large repaint while keeping a single synchronized frame", async (t) => {
      await triggerPtyResize(t);
      const { terminal, pty } = element;
      const pause = t.mock.method(pty, "pause");
      const resume = t.mock.method(pty, "resume");
      const drained = Promise.withResolvers();
      const writeText = terminal.write.bind(terminal);
      const write = t.mock.method(terminal, "write", (text, parsed) => {
        writeText(text, () => {
          parsed?.();
          if (text.endsWith("\x1b[?2026l")) drained.resolve();
        });
      });
      const text = "0123456789".repeat(15000) + "\r\nend";
      pty.emitter.emit("data", "\x1b[2J");
      pty.emitter.emit("data", text);
      await drained.promise;
      const parts = globalThis.callArgs(write);
      assert.ok(parts.every(([part]) => part.length <= 8192));
      assert.equal(
        parts.map(([part]) => part).join(""),
        "\x1b[?2026h\x1b[2J" + text + "\x1b[?2026l",
      );
      assert.equal(pause.mock.callCount(), 1);
      assert.equal(resume.mock.callCount(), 1);
    });
  });
});
