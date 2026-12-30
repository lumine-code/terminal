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

  async function fitViewport() {
    element.style.cssText =
      "position:fixed;inset:0 auto auto 0;width:500px;height:260px;overflow:hidden";
    const fit = new FitAddon();
    fit.activate(element.terminal);
    await window.waitForFrames(
      () => {
        const size = fit.proposeDimensions();
        return size?.cols === element.terminal.cols && size.rows === element.terminal.rows;
      },
      { description: "fit the initial terminal viewport" },
    );
    element.refitTerminal();
    return fit;
  }

  // `FitAddon#proposeDimensions` measures the container with `parseInt`, so a
  // pane that is hidden or mid-collapse proposes `{ cols: NaN, rows: NaN }` —
  // its 2×1 clamp is `Math.max`, which passes NaN through. NaN also escapes
  // the changed-geometry guard, because it equals nothing, itself included.
  // Forwarded anyway, JSON flattens it to null in transit, node-pty throws on
  // the non-positive size, and the uncaught exception kills the worker that
  // serves every terminal in the window.
  describe("resizePtyToTerminal()", () => {
    it("measures once and leaves a stable selection and viewport alone", async (t) => {
      const { terminal } = element;
      await fitViewport();
      terminal.select(0, 0, 3);
      const propose = t.mock.method(FitAddon.prototype, "proposeDimensions");
      const preserve = t.mock.method(element, "preserveViewDuringResize");
      const resize = t.mock.method(element.pty, "resize");
      element.refitTerminal();
      assert.equal(propose.mock.callCount(), 1);
      assert.equal(preserve.mock.callCount(), 0);
      assert.equal(resize.mock.callCount(), 0);
    });

    it("keeps copy-on-select user-driven while fitting the renderer", async (t) => {
      await fitViewport();
      const { terminal } = element;
      const write = t.mock.method(lumine.clipboard, "write", () => {});
      lumine.config.set("terminal.behavior.copyTextOnSelect", true);
      await new Promise((resolve) => terminal.write("saved text\r\n".repeat(220), resolve));
      terminal.select(0, 100, 5);
      assert.equal(write.mock.callCount(), 1);
      const read = t.mock.method(terminal, "getSelection");
      element.preserveViewDuringResize(() => terminal.resize(8, terminal.rows + 1), 8);
      element.preserveViewDuringResize(() => terminal.resize(20, terminal.rows), 20);
      assert.equal(read.mock.callCount(), 0);
      assert.equal(write.mock.callCount(), 1);
      assert.equal(terminal.getSelection(), "saved");
      terminal.select(6, 100, 4);
      assert.equal(write.mock.callCount(), 2);
      globalThis.assertCalledWith(write, "text");
    });

    it("moves active and inactive match borders with the selected cells on the first frame", async (t) => {
      await fitViewport();
      const { terminal, findPalette } = element;
      const addon = findPalette.searchAddon;
      const cols = terminal.cols;
      assert.ok(cols >= 16, "the terminal must fit both occurrences");
      const text = "hit" + ".".repeat(cols - 8) + "hit";
      await new Promise((resolve) => terminal.write(text + "\r\nend", resolve));
      findPalette.search("hit");
      findPalette.findNext();
      element.flushXtermRender();
      const rescan = t.mock.method(addon, "_highlightAllMatches");
      const width = cols - 3;
      element.preserveViewDuringResize(() => terminal.resize(width, terminal.rows), width);
      const positions = () =>
        [...terminal._core._decorationService.decorations]
          .map(({ marker, options }) => [marker.line, options.x, options.width])
          .sort();
      const expected = [
        [0, 0, 3],
        [0, width - 2, 2],
        [0, width - 2, 2],
        [1, 0, 1],
        [1, 0, 1],
      ].sort();
      element.flushXtermRender();
      assert.equal(rescan.mock.callCount(), 0);
      assert.equal(terminal.getSelection(), "hit");
      assert.deepEqual(positions(), expected);
      assert.equal(findPalette.resultIndex, 1);
      await window.waitForFrames(() => rescan.mock.callCount() > 0, {
        description: "rescan the rewrapped search results",
      });
      assert.equal(findPalette.resultIndex, 1);
      assert.deepEqual(positions(), expected);
      assert.equal(terminal.getSelection(), "hit");
    });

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

  for (const width of [500, 370]) {
    it(`presents hidden output on the first visible layout at ${width}px`, async (t) => {
      const { terminal } = element;
      const fit = await fitViewport();
      const service = terminal._core._renderService;
      element.style.display = "none";
      await window.waitForFrames(() => service._isPaused, {
        description: "pause the hidden renderer",
      });
      const paints = [];
      terminal.onRender(() =>
        paints.push([terminal.cols, terminal.buffer.active.getLine(0).translateToString(true)]),
      );
      await new Promise((resolve) => terminal.write("hidden update", resolve));
      assert.equal(paints.length, 0);
      let firstLayout;
      const observer = new ResizeObserver(([entry]) => {
        if (entry.contentRect.width && !firstLayout) firstLayout = paints.slice();
      });
      t.after(() => observer.disconnect());
      observer.observe(element.div.main);
      element.style.width = width + "px";
      element.style.display = "";
      await window.waitForFrames(() => firstLayout, {
        description: "present the restored terminal",
      });
      assert.deepEqual(firstLayout, [[fit.proposeDimensions().cols, "hidden update"]]);
    });
  }

  describe("resize repaint hold", () => {
    async function triggerPtyResize(t) {
      await fitViewport();
      const resize = t.mock.method(element.pty, "resize", () => {});
      element.terminal.options.fontSize += 6;
      element.refitTerminal();
      assert.equal(resize.mock.callCount(), 1);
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
      await window.waitForFrames(() => !element.classList.contains("terminal--resize-settling"));
      let write = testContext.mock.method(element.terminal, "write", () => {});
      element.pty.emitter.emit("data", "plain output");
      globalThis.assertCalledWith(write, "plain output");
    });

    it("does not reattach the repaint hold when a render listener closes the session", async (t) => {
      await triggerPtyResize(t);
      const { terminal, pty } = element;
      const debouncer = terminal._core._renderService._renderDebouncer;
      const render = debouncer._renderCallback;
      terminal.onRender(() => element.destroy());
      terminal.refresh(0, 0);
      pty.emitter.emit("data", "retired output");
      assert.equal(debouncer._renderCallback, render);
      assert.equal(element.isPtyProcessRunning(), false);
    });

    it("keeps a held repaint on the old side of the session reset", async (t) => {
      await triggerPtyResize(t);
      element.pty.emitter.emit("data", "old repaint\r\n");
      await element.restartPtyProcess();
      await expectFreshOutput();
    });

    it("parses immediately without painting an intermediate erased screen", async (t) => {
      const { terminal, pty } = element;
      const parsed = () => new Promise((resolve) => terminal.write("", resolve));
      terminal.write("original");
      await parsed();
      await triggerPtyResize(t);
      const rendered = [];
      const line = () => terminal.buffer.active.getLine(0).translateToString(true);
      terminal.onRender(() => rendered.push(line()));
      pty.emitter.emit("data", "\x1b[2J\x1b[H");
      await parsed();
      assert.equal(line(), "");
      // A gap longer than the ordinary quiet period must not flash blank.
      await wait(55);
      pty.emitter.emit("data", "replacement");
      await window.waitForFrames(() => rendered.includes("replacement"));
      assert.ok(!rendered.includes(""), JSON.stringify(rendered));
    });

    for (const [name, interact] of [
      ["typed input", () => element.terminal.input("x")],
      ["bracketed paste", () => element.terminal.paste("text")],
      ["workspace paste", () => element.model.paste("text")],
      ["command", () => element.model.run("echo test")],
      ["wheel", () => element.div.terminal.dispatchEvent(new WheelEvent("wheel", { deltaY: 10 }))],
      ["pointer press", () => element.div.terminal.dispatchEvent(new PointerEvent("pointerdown"))],
    ]) {
      it(`releases a complete resize repaint immediately on ${name}`, async (t) => {
        await triggerPtyResize(t);
        const { terminal, pty } = element;
        const debouncer = terminal._core._renderService._renderDebouncer;
        const render = debouncer._renderCallback;
        pty.emitter.emit("data", "\x1b[?2004hprompt");
        await new Promise((resolve) => terminal.write("", resolve));
        assert.notEqual(debouncer._renderCallback, render);
        interact();
        assert.equal(debouncer._renderCallback, render);
        pty.emitter.emit("data", "x");
        assert.equal(debouncer._renderCallback, render, "typing must not reopen the hold");
      });
    }

    it("keeps a queued erase hidden until the first nonempty input echo", async (t) => {
      const { terminal, pty } = element;
      await new Promise((resolve) => terminal.write("original", resolve));
      await triggerPtyResize(t);
      const debouncer = terminal._core._renderService._renderDebouncer;
      const render = debouncer._renderCallback;
      const frames = [];
      terminal.onRender(() =>
        frames.push(terminal.buffer.active.getLine(0).translateToString(true)),
      );
      pty.emitter.emit("data", "\x1b[2J\x1b[H");
      terminal.input("x");
      assert.notEqual(debouncer._renderCallback, render);
      await new Promise((resolve) => terminal.write("", resolve));
      element.flushXtermRender();
      assert.notEqual(debouncer._renderCallback, render);
      pty.emitter.emit("data", "prompt x");
      await new Promise((resolve) => terminal.write("", resolve));
      assert.equal(debouncer._renderCallback, render);
      element.flushXtermRender();
      assert.ok(!frames.includes(""), "the erased viewport was presented");
      assert.equal(frames.at(-1), "prompt x");
    });

    it("keeps an erase in the next parser window hidden after input", async (t) => {
      const { terminal, pty } = element;
      const parsed = () => new Promise((resolve) => terminal.write("", resolve));
      terminal.write("original");
      await parsed();
      await triggerPtyResize(t);
      const frames = [];
      const line = () => terminal.buffer.active.getLine(0).translateToString(true);
      terminal.onRender(() => frames.push(line()));
      // The first window leaves the old text intact. The same PTY message
      // already contains an erase that the parser has not reached yet.
      pty.emitter.emit("data", "\r".repeat(32 * 1024) + "\x1b[2J\x1b[H");
      terminal.input("x");
      await window.waitForFrames(() => line() === "", {
        description: "parse the erase from the second window",
      });
      element.flushXtermRender();
      assert.ok(!frames.includes(""), "the queued erase was painted");
      pty.emitter.emit("data", "prompt x");
      await parsed();
      element.flushXtermRender();
      assert.equal(frames.at(-1), "prompt x");
    });

    it("leaves a resize repaint held for terminal-generated status replies", async (t) => {
      await triggerPtyResize(t);
      const { terminal, pty } = element;
      const reply = t.mock.method(pty, "write", () => {});
      const debouncer = terminal._core._renderService._renderDebouncer;
      const render = debouncer._renderCallback;
      pty.emitter.emit("data", "partial\x1b[6n");
      await new Promise((resolve) => terminal.write("", resolve));
      assert.equal(reply.mock.callCount(), 1);
      assert.notEqual(debouncer._renderCallback, render);
      terminal.input("x");
      assert.equal(debouncer._renderCallback, render);
    });

    it("preserves split control sequences and application-owned synchronized output", async (t) => {
      const { terminal, pty } = element;
      await triggerPtyResize(t);
      const parsed = () => new Promise((resolve) => terminal.write("", resolve));
      const modes = terminal._core.coreService.decPrivateModes;
      pty.emitter.emit("data", "\x1b[?2026hvalue\x1b[3");
      await parsed();
      await wait(55);
      assert.equal(modes.synchronizedOutput, true);
      pty.emitter.emit("data", "1mRED\x1b[?2026l");
      await parsed();
      const line = terminal.buffer.active.getLine(0);
      assert.equal(line.translateToString(true), "valueRED");
      assert.equal(line.getCell(5).getFgColor(), 1);
      assert.equal(modes.synchronizedOutput, false);
    });

    it("presents a drained plain stream on each requested frame after resize", async (t) => {
      await triggerPtyResize(t);
      const { terminal, pty } = element;
      const frames = [];
      terminal.onRender(() =>
        frames.push(terminal.buffer.active.getLine(0).translateToString(true)),
      );
      for (const value of ["first", "second", "third"]) {
        pty.emitter.emit("data", "\x1b[2J\x1b[H" + value);
        await new Promise((resolve) => terminal.write("", resolve));
        element.flushXtermRender();
        assert.equal(frames.at(-1), value);
      }
    });

    it("does not paint a header alone when an erased screen arrives in parts", async (t) => {
      const { terminal, pty } = element;
      const parsed = () => new Promise((resolve) => terminal.write("", resolve));
      terminal.write("old\r\nbody\r\nfooter");
      await parsed();
      await triggerPtyResize(t);
      const frames = [];
      terminal.onRender(() => {
        const b = terminal.buffer.active;
        frames.push([b.getLine(0).translateToString(true), b.getLine(2).translateToString(true)]);
      });
      pty.emitter.emit("data", "\x1b[2");
      await parsed();
      pty.emitter.emit("data", "J\x1b[Hheader");
      await parsed();
      element.flushXtermRender();
      assert.ok(!frames.some(([header]) => header === "header"));
      pty.emitter.emit("data", "\r\nbody\r\ncomplete");
      await parsed();
      element.flushXtermRender();
      assert.deepEqual(frames.at(-1), ["header", "complete"]);
    });

    it("presents a shorter synchronized screen immediately and an ordinary shorter one at rest", async (t) => {
      const { terminal, pty } = element;
      const parsed = () => new Promise((resolve) => terminal.write("", resolve));
      terminal.write("first\r\nsecond\r\nthird");
      await parsed();
      await triggerPtyResize(t);
      const frames = [];
      terminal.onRender(() =>
        frames.push(terminal.buffer.active.getLine(0).translateToString(true)),
      );
      pty.emitter.emit("data", "\x1b[?2026h\x1b[2J\x1b[Hdone\r\nbody\x1b[?2026l");
      await parsed();
      element.flushXtermRender();
      assert.equal(frames.at(-1), "done");
      pty.emitter.emit("data", "\x1b[2J\x1b[Hshort");
      await window.waitForFrames(() => frames.at(-1) === "short", {
        description: "present a deliberately shorter screen",
      });
    });

    it("keeps a split redraw hidden through a tab switch", async (t) => {
      const { terminal, pty } = element;
      await new Promise((resolve) => terminal.write("original", resolve));
      await triggerPtyResize(t);
      const frames = [];
      terminal.onRender(() =>
        frames.push(terminal.buffer.active.getLine(0).translateToString(true)),
      );
      pty.emitter.emit("data", "\x1b[2J\x1b[H");
      await new Promise((resolve) => terminal.write("", resolve));
      element.style.display = "none";
      await window.waitForFrames(() => terminal._core._renderService._isPaused, {
        description: "pause the tab during an unfinished repaint",
      });
      element.style.display = "";
      await window.waitForFrames(() => !terminal._core._renderService._isPaused, {
        description: "reveal the tab before the replacement arrives",
      });
      pty.emitter.emit("data", "replacement");
      await window.waitForFrames(() => frames.includes("replacement"), {
        description: "present the replacement",
      });
      assert.ok(!frames.includes(""), "exposed a partial erase during the tab switch");
    });

    it("presents each complete synchronized update without a second quiet period", async (t) => {
      await triggerPtyResize(t);
      const { terminal, pty } = element;
      const parsed = () => new Promise((resolve) => terminal.write("", resolve));
      const frames = [];
      terminal.onRender(() =>
        frames.push(terminal.buffer.active.getLine(0).translateToString(true)),
      );
      for (const value of ["first", "second", "third"]) {
        pty.emitter.emit("data", "\x1b[?2026h\x1b[2J\x1b[H" + value + "\x1b[?20");
        await parsed();
        element.flushXtermRender();
        assert.equal(terminal.modes.synchronizedOutputMode, true);
        assert.notEqual(frames.at(-1), value);
        pty.emitter.emit("data", "26l");
        await parsed();
        element.flushXtermRender();
        assert.equal(terminal.modes.synchronizedOutputMode, false);
        assert.equal(frames.at(-1), value);
      }
    });

    it("shows a drained parser turn when a slow handler outlasts the first paint timer", async (t) => {
      await triggerPtyResize(t);
      const { terminal, pty } = element;
      const resume = Promise.withResolvers();
      const entered = Promise.withResolvers();
      const listener = terminal.parser.registerOscHandler(1234, () => {
        entered.resolve();
        return resume.promise;
      });
      t.after(() => listener.dispose());
      const frames = [];
      terminal.onRender(() =>
        frames.push(terminal.buffer.active.getLine(0).translateToString(true)),
      );
      pty.emitter.emit("data", "\x1b[2J\x1b[Hpart\x1b]1234;wait\x07ial");
      await entered.promise;
      try {
        await wait(55);
        element.flushXtermRender();
        assert.ok(!frames.includes("part"));
      } finally {
        resume.resolve(true);
      }
      await new Promise((resolve) => terminal.write("", resolve));
      element.flushXtermRender();
      assert.equal(frames.at(-1), "partial");
    });

    it("eventually shows a deliberate clear and restores normal rendering", async (t) => {
      const { terminal, pty } = element;
      await triggerPtyResize(t);
      const debouncer = terminal._core._renderService._renderDebouncer;
      const render = debouncer._renderCallback;
      pty.emitter.emit("data", "\x1b[2J");
      let painted = false;
      terminal.onRender(() => (painted = true));
      await window.waitForFrames(() => painted && debouncer._renderCallback === render);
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
          if (text.endsWith("end")) drained.resolve();
        });
      });
      const text = "0123456789".repeat(15000) + "\r\nend";
      pty.emitter.emit("data", "\x1b[2J");
      pty.emitter.emit("data", text);
      await drained.promise;
      const parts = globalThis.callArgs(write);
      assert.ok(parts.every(([part]) => part.length <= 8192));
      assert.equal(parts.map(([part]) => part).join(""), "\x1b[2J" + text);
      assert.equal(pause.mock.callCount(), 1);
      assert.equal(resume.mock.callCount(), 1);
    });
  });
});
