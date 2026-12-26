const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { TerminalElement } = require("../../lib/element");
const { TerminalModel } = require("../../lib/model");
let TerminalPackage = require("../../lib/terminal");
const { Terminal } = require("@xterm/xterm");
const { FitAddon } = require("@xterm/addon-fit");
const { Pty, PtyHost } = require("../../lib/pty");
const { configSchema } = require("../../package.json");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const timers = require("node:timers");

const {
  activatePackage,
  wait,
  registerRendererPtyModule,
  createMockWorkerProcess,
} = require("../helpers");
registerRendererPtyModule(TerminalElement, { Pty, PtyHost });

const path = require("path");
const temp = require("@lumine-code/fs-temp");
temp.track();

let createdElements = [];

describe("TerminalElement", () => {
  let savedPlatform = process.platform;
  let element, tmpdir;

  const defaultTerminalUri = "terminal://some-session-id/";
  async function createElement(testContext, uri = defaultTerminalUri) {
    let terminals = new Set();
    let model = new TerminalModel({ uri, terminals });
    await model.ready();
    model.pane = {
      removeItem: testContext.mock.fn(),
      getActiveItem: testContext.mock.fn(),
      destroyItem: testContext.mock.fn(),
    };

    let terminalElement = TerminalElement.create();
    await terminalElement.initialize(model);
    await terminalElement.createTerminal();
    globalThis.attachToDOM(terminalElement);
    createdElements.push(terminalElement);
    return terminalElement;
  }

  beforeEach(async (testContext) => {
    TerminalPackage = (await activatePackage()).mainModule;
    await lumine.updateProcessEnvAndTriggerHooks();

    let ptyProcess = {
      kill: testContext.mock.fn(),
      write: testContext.mock.fn(),
      resize: testContext.mock.fn(),
      on: testContext.mock.fn(),
      removeAllListeners: testContext.mock.fn(),
    };
    ptyProcess.title = "some-test-process";
    // Each spec observes its own host; the shared one otherwise survives from
    // whichever spec booted it first.
    PtyHost.releaseShared();
    testContext.mock.method(PtyHost.prototype, "spawn", createMockWorkerProcess);
    const readyResult = Promise.resolve();
    testContext.mock.method(Pty.prototype, "ready", () => readyResult);
    testContext.mock.method(Pty.prototype, "kill", () => undefined);
    testContext.mock.method(lumine.shell, "openExternal", () => {});
    testContext.mock.method(lumine.shell, "openPath", () => {});
    testContext.mock.method(lumine.shell, "showItemInFolder", () => {});
    element = await createElement(testContext);
    tmpdir = await temp.mkdir();

    // These specs trigger lots of creations and destructions of elements in a
    // short period of time. This can trigger distracting terminal errors as
    // idle callbacks run for elements that have been detached. This doesn't
    // affect the outcome, but it is still annoying.
    //
    // Introducing a brief pause in between specs helps avoid this.
    await wait(50);
  });

  afterEach(async () => {
    // Pause for a tick so that we're not creating and destroying this
    // element in the same frame.
    await wait(0);
    while (createdElements.length) {
      let el = createdElements.shift();
      el.destroy();
      if (el.parentNode) {
        el.parentNode.removeChild(el);
      }
    }
    Object.defineProperty(process, "platform", {
      value: savedPlatform,
    });
    await temp.cleanup();
  });

  it("initializes", () => {
    assert.ok(element.terminal);
  });

  const writeOutput = (terminal, text) => new Promise((resolve) => terminal.write(text, resolve));
  const rendererScrollbar = (terminal) => terminal._core._viewport._scrollableElement;
  const waitForOverflow = async (canScroll) => {
    await window.waitForFrames(
      () =>
        rendererScrollbar(element.terminal)._verticalScrollbar.isNeeded() === canScroll &&
        element.classList.contains("terminal--scrollbar-scrollable") === canScroll,
      { description: `the real terminal scrollbar overflow to become ${canScroll}` },
    );
  };

  it("hides fitting chrome, shows overflowing chrome and retires activity when output fits again", async () => {
    element.terminal.clear();
    await waitForOverflow(false);
    const track = element.querySelector(".scrollbar.vertical, .xterm-scrollbar.xterm-vertical");
    assert.equal(getComputedStyle(track).visibility, "hidden");
    element.revealScrollbar();
    assert.equal(element.classList.contains("terminal--scrollbar-active"), false);

    await writeOutput(element.terminal, "visible output\r\n".repeat(element.terminal.rows * 3));
    await waitForOverflow(true);
    assert.equal(getComputedStyle(track).visibility, "visible");
    element.revealScrollbar();
    assert.equal(element.classList.contains("terminal--scrollbar-active"), true);

    element.terminal.clear();
    await waitForOverflow(false);
    assert.equal(getComputedStyle(track).visibility, "hidden");
    assert.equal(element.classList.contains("terminal--scrollbar-active"), false);
  });

  it("updates real scrollbar presence after alternate-buffer switches and viewport resize", async () => {
    await writeOutput(element.terminal, "scrollback\r\n".repeat(80));
    await waitForOverflow(true);
    await writeOutput(element.terminal, "\x1b[?1049h");
    await waitForOverflow(false);
    await writeOutput(element.terminal, "\x1b[?1049l");
    await waitForOverflow(true);
    element.terminal.resize(80, 200);
    element.terminal.clear();
    await waitForOverflow(false);
    await writeOutput(element.terminal, "fitting rows\r\n".repeat(20));
    await waitForOverflow(false);
    element.terminal.resize(80, 8);
    await waitForOverflow(true);
  });

  it("disables the renderer hide timer for real output, programmatic scroll and wheel", async (testContext) => {
    const scrollable = rendererScrollbar(element.terminal);
    assert.equal(scrollable._revealOnScroll, false);
    const hide = testContext.mock.method(scrollable._hideTimeout, "cancelAndSet");
    const scroll = testContext.mock.fn();
    const subscription = scrollable.onScroll(scroll);
    try {
      await writeOutput(element.terminal, "scrollback\r\n".repeat(80));
      await waitForOverflow(true);
      element.terminal.scrollToTop();
      element.terminal.scrollToBottom();
      scrollable
        .getDomNode()
        .dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -120 }));
      await wait(50);
      assert.ok(scroll.mock.callCount() > 0);
      assert.equal(hide.mock.callCount(), 0);
      assert.equal(element.classList.contains("terminal--scrollbar-active"), false);
    } finally {
      subscription.dispose();
    }
  });

  it("reports accepted terminal navigation, including a Shift-Page boundary, but not typing", (testContext) => {
    const reveal = testContext.mock.method(element, "revealScrollbar", () => {});
    const key = (name, code, shiftKey = false) =>
      element.terminal.textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: name,
          keyCode: code,
          shiftKey,
        }),
      );
    key("ArrowUp", 38);
    assert.equal(reveal.mock.callCount(), 1);
    key("PageUp", 33, true);
    assert.equal(reveal.mock.callCount(), 2);
    key("Tab", 9);
    assert.equal(reveal.mock.callCount(), 3);
    key("a", 65);
    assert.equal(reveal.mock.callCount(), 3);
  });

  it("keeps programmatic scroll and new output quiet but reports a handled same-match find request", async (testContext) => {
    await new Promise((resolve) => element.terminal.write("row\r\n".repeat(100), resolve));
    const reveal = testContext.mock.method(element, "revealScrollbar", () => {});
    const scroll = testContext.mock.fn();
    const subscription = element.terminal.onScroll(scroll);
    element.terminal.scrollLines(-1);
    element.terminal.scrollToTop();
    element.terminal.scrollToBottom();
    await new Promise((resolve) => element.terminal.write("new output\r\n".repeat(20), resolve));
    assert.ok(scroll.mock.callCount() > 0);
    assert.equal(reveal.mock.callCount(), 0);
    assert.equal(element.classList.contains("terminal--scrollbar-active"), false);
    subscription.dispose();
    element.findPalette.term = "row";
    element.findPalette.resultCount = 1;
    testContext.mock.method(element.findPalette.searchAddon, "findNext", () => true);
    element.findNext();
    assert.equal(reveal.mock.callCount(), 1);
  });

  it("does not extend or clear a navigation deadline when wheel or native scrolling follows it", async (testContext) => {
    await new Promise((resolve) => element.terminal.write("row\r\n".repeat(100), resolve));
    element.terminal.scrollToTop();
    let now = 0;
    let nextTimer = 0;
    const timers = new Map();
    testContext.mock.method(window.performance, "now", () => now);
    testContext.mock.method(window, "setTimeout", (callback, delay) => {
      const id = ++nextTimer;
      timers.set(id, { at: now + delay, callback });
      return id;
    });
    testContext.mock.method(window, "clearTimeout", (id) => timers.delete(id));
    const tick = (duration) => {
      now += duration;
      for (const [id, timer] of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.callback();
      }
    };
    try {
      element.revealScrollbar();
      tick(400);
      const scrollable = element.querySelector(".xterm-scrollable-element");
      scrollable.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 120 }),
      );
      element.terminal.scrollLines(1);
      assert.equal(element.classList.contains("terminal--scrollbar-active"), true);
      tick(299);
      assert.equal(element.classList.contains("terminal--scrollbar-active"), true);
      tick(1);
      assert.equal(element.classList.contains("terminal--scrollbar-active"), false);
      element.terminal.scrollToBottom();
      scrollable.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -120 }),
      );
      tick(100);
      assert.equal(element.classList.contains("terminal--scrollbar-active"), false);
    } finally {
      testContext.mock.restoreAll();
    }
  });

  it("keeps xterm's drag state until release outside the terminal", (testContext) => {
    const thumb = element.querySelector(".slider, .xterm-slider");
    const activeClass = thumb.classList.contains("xterm-slider") ? "xterm-active" : "active";
    // Exercise xterm's supported window-listener fallback for uncaptured pointers.
    testContext.mock.method(thumb, "setPointerCapture", () => {
      throw new Error("No active pointer");
    });
    thumb.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        button: 0,
        buttons: 1,
      }),
    );
    assert.equal(thumb.classList.contains(activeClass), true);
    window.dispatchEvent(
      new PointerEvent("pointermove", { pointerId: 1, buttons: 1, clientX: -100, clientY: -100 }),
    );
    assert.equal(thumb.classList.contains(activeClass), true);
    window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, buttons: 0 }));
    assert.equal(thumb.classList.contains(activeClass), false);
    assert.equal(element.classList.contains("terminal--scrollbar-active"), false);
  });

  it("retires the shared renderer activity and removes its visible class", async () => {
    await writeOutput(element.terminal, "scrollback\r\n".repeat(80));
    await waitForOverflow(true);
    element.revealScrollbar();
    assert.equal(element.classList.contains("terminal--scrollbar-active"), true);
    element.destroy();
    assert.equal(element.classList.contains("terminal--scrollbar-active"), false);
    element.revealScrollbar();
    assert.equal(element.classList.contains("terminal--scrollbar-active"), false);
  });

  describe("getShellCommand()", () => {
    let originalShell, originalComspec, originalLoginShell;

    beforeEach(() => {
      originalShell = lumine.config.get("terminal.terminal.shell");
      originalComspec = process.env.COMSPEC;
      originalLoginShell = process.env.SHELL;
      lumine.config.set("terminal.terminal.shell", "");
    });

    afterEach(() => {
      lumine.config.set("terminal.terminal.shell", originalShell);
      if (originalComspec === undefined) delete process.env.COMSPEC;
      else process.env.COMSPEC = originalComspec;
      if (originalLoginShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = originalLoginShell;
    });

    it("uses COMSPEC for a blank Windows setting without saving it", () => {
      Object.defineProperty(process, "platform", { value: "win32" });
      process.env.COMSPEC = "C:\\Windows\\System32\\cmd.exe";

      assert.equal(element.getShellCommand(), process.env.COMSPEC);
      assert.equal(lumine.config.get("terminal.terminal.shell"), "");
    });

    it("uses cmd.exe when COMSPEC is absent", () => {
      Object.defineProperty(process, "platform", { value: "win32" });
      delete process.env.COMSPEC;

      assert.equal(element.getShellCommand(), "cmd.exe");
      assert.equal(lumine.config.get("terminal.terminal.shell"), "");
    });

    it("uses the login shell for a blank Unix setting without saving it", () => {
      Object.defineProperty(process, "platform", { value: "linux" });
      process.env.SHELL = "/bin/zsh";

      assert.equal(element.getShellCommand(), "/bin/zsh");
      assert.equal(lumine.config.get("terminal.terminal.shell"), "");
    });

    it("uses /bin/sh when SHELL is absent", () => {
      Object.defineProperty(process, "platform", { value: "linux" });
      delete process.env.SHELL;

      assert.equal(element.getShellCommand(), "/bin/sh");
      assert.equal(lumine.config.get("terminal.terminal.shell"), "");
    });

    it("uses an explicitly configured shell instead of the environment default", () => {
      lumine.config.set("terminal.terminal.shell", "custom-shell");

      assert.equal(element.getShellCommand(), "custom-shell");
    });
  });

  it("keeps the PTY, terminal buffer and selection alive across physical editor windows", async () => {
    const workspace = lumine.workspace;
    globalThis.attachToDOM(workspace.getElement());
    const model = element.getModel();
    await workspace.open(model);
    const terminal = element.terminal;
    const pty = element.pty;
    await new Promise((resolve) => terminal.write("window transfer state\r\n", resolve));
    terminal.select(0, 0, 6);
    const selection = terminal.getSelection();
    const spawnCount = PtyHost.prototype.spawn.mock.callCount();
    const killed = pty.kill.mock.callCount();
    const pane = workspace.paneForItem(model);
    let extra;
    try {
      extra = await workspace.detachPane(pane);
      assert.equal(element.ownerDocument, extra.getDocument());
      assert.equal(element.terminal, terminal);
      assert.equal(element.pty, pty);
      assert.equal(terminal._core._coreBrowserService.window, extra.getDOMWindow());
      assert.equal(terminal._core._document, extra.getDocument());
      assert.equal(terminal.getSelection(), selection);
      assert.equal(PtyHost.prototype.spawn.mock.callCount(), spawnCount);
      assert.equal(pty.kill.mock.callCount(), killed);
      await workspace.attachWindow(extra);
      assert.equal(element.ownerDocument, document);
      assert.equal(element.terminal, terminal);
      assert.equal(element.pty, pty);
      assert.equal(terminal._core._document, document);
      assert.equal(terminal.getSelection(), selection);
      assert.equal(pty.kill.mock.callCount(), killed);
    } finally {
      await workspace.discardEditorWindows();
    }
  });

  // The worker process behind a running terminal can die on its own — a crash
  // inside `node-pty`, or its own uncaught-exception handler. `onExit` cannot
  // report that: it describes a shell that exited through the worker, which a
  // worker that is gone can no longer do.
  describe("when the worker process dies", () => {
    it("says so and stops claiming to be running", async (testContext) => {
      testContext.mock.method(lumine.notifications, "addError", () => {});
      assert.ok(element.isPtyProcessRunning());

      element.pty.process.emit("exit", 1, null);
      await wait(0);

      assert.ok(lumine.notifications.addError.mock.callCount() > 0);
      let [message, options] = lumine.notifications.addError.mock.calls.at(-1).arguments;
      assert.equal(message, "Terminal process stopped unexpectedly");
      assert.ok(options.detail.includes("exited unexpectedly"));
      assert.ok(!element.isPtyProcessRunning());
    });

    // A crash loop is invisible if each crash quietly starts another shell, and
    // the scrollback of the session that died is worth keeping on screen.
    it("does not restart the shell by itself", async (testContext) => {
      testContext.mock.method(element, "restartPtyProcess", () => {});

      element.pty.process.emit("exit", 1, null);
      await wait(0);

      assert.equal(element.restartPtyProcess.mock.callCount(), 0);
    });
  });

  it("initializes with the correct session ID", () => {
    assert.equal(element.getAttribute("session-id"), "some-session-id");
  });

  describe("destroy()", () => {
    it("does not focus a disposed renderer when readiness settles after retirement", async (testContext) => {
      let release;
      const readyResult2 = new Promise((resolve) => (release = resolve));
      testContext.mock.method(element, "ready", () => readyResult2);
      const focus = testContext.mock.method(element.terminal, "focus");
      const setActive = testContext.mock.method(element.getModel(), "setActive");
      const pending = element.focusTerminal();

      element.destroy();
      release();
      await pending;

      assert.equal(focus.mock.callCount(), 0);
      assert.equal(setActive.mock.callCount(), 0);
    });

    it("kills the pty", () => {
      element.destroy();
      assert.ok(element.pty.kill.mock.callCount() > 0);
    });

    it("destroys the terminal", (testContext) => {
      testContext.mock.method(element.terminal, "dispose");
      element.destroy();
      assert.ok(element.terminal.dispose.mock.callCount() > 0);
    });

    it("disposes subscriptions", (testContext) => {
      testContext.mock.method(element.subscriptions, "dispose");
      element.destroy();
      assert.ok(element.subscriptions.dispose.mock.callCount() > 0);
    });

    it("does not refresh the renderer after disposal", async () => {
      let errors = [];
      let recordError = (event) => errors.push(event.error);
      window.addEventListener("error", recordError);
      try {
        element.destroy();
        // Ligature teardown schedules rendering through requestAnimationFrame.
        // Let that frame and the one after it run before checking the result.
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      } finally {
        window.removeEventListener("error", recordError);
      }
      assert.deepEqual(errors, []);
    });

    it("retires a pending ligature font refresh with its terminal", async (testContext) => {
      lumine.config.set("terminal.xterm.ligatures", true);
      const { LigaturesAddon } = await TerminalElement.loadXtermRuntime();
      const activate = testContext.mock.method(LigaturesAddon.prototype, "activate");
      const view = await createElement(testContext);
      const target = activate.mock.calls.at(-1).arguments[0];
      const refresh = testContext.mock.method(view.terminal, "refresh");
      target.refresh(0, target.rows - 1);
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          refresh.mock.calls,
          [0, view.terminal.rows - 1],
        ),
      );
      view.destroy();
      refresh.mock.resetCalls();
      target.refresh(0, target.rows - 1);
      assert.equal(refresh.mock.callCount(), 0);
    });
  });

  describe("pathIsDirectory()", () => {
    it("returns false when path omitted", async () => {
      assert.equal(await element.pathIsDirectory(), false);
    });

    it("returns false when path is undefined", async () => {
      assert.equal(await element.pathIsDirectory(undefined), false);
    });

    it("returns false when path is null", async () => {
      assert.equal(await element.pathIsDirectory(null), false);
    });

    it("returns false when path is nonexistent directory", async () => {
      let isDirectory = await element.pathIsDirectory(path.join(tmpdir, "non-existent-dir"));
      assert.equal(isDirectory, false);
    });

    it("returns true when path is temp directory", async () => {
      let isDirectory = await element.pathIsDirectory(tmpdir);
      assert.equal(isDirectory, true);
    });
  });

  it("getCwd() returns the correct cwd", async () => {
    element.model.cwd = tmpdir;
    assert.equal(await element.getCwd(), tmpdir);
  });

  describe("createTerminal()", () => {
    async function createUnstartedElement(testContext) {
      let terminals = new Set();
      let model = new TerminalModel({
        uri: `terminal://pending-${Date.now()}-${Math.random()}/`,
        terminals,
      });
      await model.ready();
      model.pane = {
        removeItem: testContext.mock.fn(),
        getActiveItem: testContext.mock.fn(),
        destroyItem: testContext.mock.fn(),
      };
      let candidate = TerminalElement.create();
      await candidate.initialize(model);
      createdElements.push(candidate);
      return candidate;
    }

    it("creates a terminal object", () => {
      assert.ok(element.terminal);
    });

    it("creates a pty instance", () => {
      assert.ok(element.pty);
    });

    // The worker is booted at the top of `#createTerminal` so its startup runs
    // alongside xterm's, and `restartPtyProcess` adopts it rather than booting
    // a second one. Two workers here would mean the head start was thrown away
    // and a ~100MB process leaked with it.
    it("boots exactly one worker for the terminal it creates", () => {
      assert.equal(PtyHost.prototype.spawn.mock.callCount(), 1);
      assert.equal(element.pty.launched, true);
    });

    it("coalesces concurrent creation", async (testContext) => {
      let resolveEnvironment;
      let environment = new Promise((resolve) => (resolveEnvironment = resolve));
      let candidate = await createUnstartedElement(testContext);
      const waitForShellEnvironmentResult = environment;
      testContext.mock.method(
        candidate,
        "waitForShellEnvironment",
        () => waitForShellEnvironmentResult,
      );

      let first = candidate.createTerminal();
      let second = candidate.createTerminal();
      assert.equal(second, first);

      resolveEnvironment();
      await first;
      assert.ok(candidate.terminal);
      assert.equal(candidate.pty.launched, true);
    });

    it("cleans up a booting worker after rejection and allows retry", async (testContext) => {
      let candidate = await createUnstartedElement(testContext);
      testContext.mock.method(
        candidate,
        "waitForShellEnvironment",
        (
          (values) => () =>
            values.shift()
        )([Promise.reject(new Error("environment failed")), Promise.resolve()]),
      );
      let killsBefore = Pty.prototype.kill.mock.callCount();

      await assert.rejects(
        candidate.createTerminal(),
        (error) => error instanceof Error && error.message === "environment failed",
      );
      assert.equal(Pty.prototype.kill.mock.callCount(), killsBefore + 1);

      await candidate.createTerminal();
      assert.ok(candidate.terminal);
      assert.equal(candidate.pty.launched, true);
    });

    it("disposes a partially-created xterm and allows retry after a late rejection", async (testContext) => {
      let candidate = await createUnstartedElement(testContext);
      let attempts = 0;
      testContext.mock.method(candidate, "getEnvForLaunch", async () => {
        if (attempts++ === 0) throw new Error("environment launch failed");
        return candidate.getEnv();
      });

      await assert.rejects(
        candidate.createTerminal(),
        (error) => error instanceof Error && error.message === "environment launch failed",
      );
      assert.equal(candidate.terminal, undefined);

      await candidate.createTerminal();
      assert.ok(candidate.terminal);
      assert.equal(candidate.pty.launched, true);
    });

    it("does not create resources after being destroyed while waiting", async (testContext) => {
      let resolveEnvironment;
      let environment = new Promise((resolve) => (resolveEnvironment = resolve));
      let candidate = await createUnstartedElement(testContext);
      const waitForShellEnvironmentResult2 = environment;
      testContext.mock.method(
        candidate,
        "waitForShellEnvironment",
        () => waitForShellEnvironmentResult2,
      );

      let creating = candidate.createTerminal();
      candidate.destroy();
      resolveEnvironment();
      await creating;

      assert.equal(candidate.terminal, undefined);
      assert.equal(candidate.pty, undefined);
    });

    it("loads xterm while shell setup waits and creates nothing after import retirement", async (testContext) => {
      const runtime = await TerminalElement.loadXtermRuntime();
      let releaseRuntime;
      const pendingRuntime = new Promise((resolve) => (releaseRuntime = resolve));
      let releaseEnvironment;
      const environment = new Promise((resolve) => (releaseEnvironment = resolve));
      let entered;
      const importing = new Promise((resolve) => (entered = resolve));
      const load = testContext.mock.method(TerminalElement, "loadXtermRuntime", () => {
        entered();
        return pendingRuntime;
      });
      const candidate = await createUnstartedElement(testContext);
      const waitForShellEnvironmentResult3 = environment;
      testContext.mock.method(
        candidate,
        "waitForShellEnvironment",
        () => waitForShellEnvironmentResult3,
      );
      const kills = Pty.prototype.kill.mock.callCount();
      const creating = candidate.createTerminal();
      await importing;
      assert.equal(load.mock.callCount(), 1);
      assert.equal(candidate.waitForShellEnvironment.mock.callCount(), 1);
      candidate.destroy();
      releaseEnvironment();
      releaseRuntime(runtime);
      await creating;
      assert.equal(candidate.terminal, undefined);
      assert.equal(candidate.pty, undefined);
      assert.equal(Pty.prototype.kill.mock.callCount(), kills + 1);
    });

    it("cleans its booting worker after an import error and retries creation", async (testContext) => {
      const runtime = await TerminalElement.loadXtermRuntime();
      const candidate = await createUnstartedElement(testContext);
      testContext.mock.method(
        TerminalElement,
        "loadXtermRuntime",
        (
          (values) => () =>
            values.shift()
        )([Promise.reject(new Error("xterm import failed")), Promise.resolve(runtime)]),
      );
      const kills = Pty.prototype.kill.mock.callCount();
      await assert.rejects(
        candidate.createTerminal(),
        (error) => error instanceof Error && error.message === "xterm import failed",
      );
      assert.equal(candidate.terminal, undefined);
      assert.equal(Pty.prototype.kill.mock.callCount(), kills + 1);
      await candidate.createTerminal();
      assert.ok(candidate.terminal);
      assert.equal(candidate.pty.launched, true);
    });

    it("keeps another terminal's pending runtime usable after one terminal closes", async (testContext) => {
      const runtime = await TerminalElement.loadXtermRuntime();
      let release;
      const pending = new Promise((resolve) => (release = resolve));
      let entered;
      const importing = new Promise((resolve) => (entered = resolve));
      let callers = 0;
      testContext.mock.method(TerminalElement, "loadXtermRuntime", () => {
        if (++callers === 2) entered();
        return pending;
      });
      const first = await createUnstartedElement(testContext);
      const second = await createUnstartedElement(testContext);
      const firstCreation = first.createTerminal();
      const secondCreation = second.createTerminal();
      await importing;
      first.destroy();
      release(runtime);
      await Promise.all([firstCreation, secondCreation]);
      assert.equal(first.terminal, undefined);
      assert.equal(first.pty, undefined);
      assert.ok(second.terminal);
      assert.equal(second.pty.launched, true);
    });
  });

  describe("getExtraXTermOptions()", () => {
    it("passes along values defined in the package config", () => {
      lumine.config.set("terminal.xterm.additionalOptions", `{ "foo": false }`);
      assert.deepEqual(element.getExtraXTermOptions(), { foo: false });
    });

    it("notifies the user when the config field is invalid JSON", (testContext) => {
      testContext.mock.method(lumine.notifications, "addError");
      lumine.config.set("terminal.xterm.additionalOptions", `{ "foo": false`);
      assert.deepEqual(element.getExtraXTermOptions(), {});
      assert.ok(lumine.notifications.addError.mock.callCount() > 0);
    });
  });

  describe("getOverviewRulerOptions()", () => {
    it("sizes the overlay from the editor token without creating a native probe", (testContext) => {
      element.style.setProperty("--scrollbar-size-editor", "14px");
      testContext.mock.method(element, "appendChild");
      assert.equal(element.getOverviewRulerOptions().width, 14);
      assert.equal(element.appendChild.mock.callCount(), 0);
    });

    it("uses the same supported thickness bounds as the shared scrollbar", () => {
      element.style.setProperty("--scrollbar-size-editor", "80px");
      assert.equal(element.getOverviewRulerOptions().width, 40);
      element.style.setProperty("--scrollbar-size-editor", "1px");
      assert.equal(element.getOverviewRulerOptions().width, 4);
    });
  });

  it("jumps immediately on an xterm track press and cancels pending smooth scrolling", () => {
    const scrollable = element.terminal._core._viewport._scrollableElement;
    const model = scrollable._scrollable;
    scrollable.setScrollDimensions({ height: 200, scrollHeight: 2000 });
    model.setSmoothScrollDuration(1000);
    model.setScrollPositionNow({ scrollTop: 0 });
    model.setScrollPositionSmooth({ scrollTop: 1800 });
    assert.equal(model.hasPendingScrollAnimation(), true);

    const track = element.querySelector(
      ".xterm-scrollable-element > .scrollbar.vertical, .xterm-scrollable-element > .xterm-scrollbar.xterm-vertical",
    );
    const top = track.getBoundingClientRect().top;
    const expected =
      scrollable._verticalScrollbar._scrollbarState.getDesiredScrollPositionFromOffset(140);
    track.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        buttons: 1,
        pointerId: 1,
        pointerType: "mouse",
        clientY: top + 140,
      }),
    );
    assert.equal(model.getCurrentScrollPosition().scrollTop, expected);
    assert.ok(expected > 0);
    assert.equal(model.hasPendingScrollAnimation(), false);
    track.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        button: 0,
        pointerId: 1,
        pointerType: "mouse",
      }),
    );
  });

  describe("getEnv()", () => {
    it("advertises truecolor support", () => {
      assert.equal(element.getEnv().COLORTERM, "truecolor");
    });

    it("identifies Lumine and its version", () => {
      let env = element.getEnv();
      assert.equal(env.TERM_PROGRAM, "lumine");
      assert.equal(env.TERM_PROGRAM_VERSION, lumine.application.getVersion());
    });

    it("removes inherited terminal, multiplexer, GUI launcher, and Electron metadata", () => {
      let inherited = {
        ALACRITTY_LOG: "1",
        ELECTRON_RUN_AS_NODE: "1",
        GHOSTTY_RESOURCES_DIR: "ghostty",
        ITERM_SESSION_ID: "iterm",
        KITTY_WINDOW_ID: "kitty",
        KONSOLE_VERSION: "konsole",
        TERM_SESSION_ID: "term",
        VSCODE_INJECTION: "vscode",
        VTE_VERSION: "vte",
        WEZTERM_PANE: "wezterm",
        WT_SESSION: "wt",
        TMUX: "tmux",
        TMUX_PANE: "pane",
        STY: "screen",
        SSH_TTY: "/dev/pts/1",
        DESKTOP_STARTUP_ID: "desktop",
        GIO_LAUNCHED_DESKTOP_FILE: "lumine.desktop",
        XDG_ACTIVATION_TOKEN: "token",
      };
      let original = Object.fromEntries(
        Object.keys(inherited).map((key) => [key, process.env[key]]),
      );
      try {
        Object.assign(process.env, inherited);
        let env = element.getEnv();
        for (let key of Object.keys(inherited)) assert.equal(env[key], undefined);
      } finally {
        for (let [key, value] of Object.entries(original)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    it("removes AppImage launcher state even when APPIMAGE is empty", () => {
      let keys = ["APPIMAGE", "LD_LIBRARY_PATH", "ARGV0", "OWD", "APPDIR"];
      let original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
      try {
        process.env.APPIMAGE = "";
        process.env.LD_LIBRARY_PATH = "app-libraries";
        process.env.ARGV0 = "lumine";
        process.env.OWD = "/old-working-directory";
        process.env.APPDIR = "/mounted-appimage";

        let env = element.getEnv();
        for (let key of keys) assert.equal(env[key], undefined);
      } finally {
        for (let [key, value] of Object.entries(original)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    it("applies fallback, inherited, sanitized, Lumine, override, and delete layers in order", () => {
      let originalSafe = process.env.TERMINAL_TEST_SAFE;
      try {
        process.env.TERMINAL_TEST_SAFE = "inherited";
        lumine.config.set(
          "terminal.terminal.env.fallbackEnv",
          JSON.stringify({ TERMINAL_TEST_SAFE: "fallback", TERM_PROGRAM: "foreign" }),
        );
        lumine.config.set(
          "terminal.terminal.env.overrideEnv",
          JSON.stringify({ TERMINAL_TEST_SAFE: "override", TERM_PROGRAM: "custom" }),
        );
        lumine.config.set("terminal.terminal.env.deleteEnv", ["COLORTERM"]);

        let env = element.getEnv(3100);
        assert.equal(env.TERMINAL_TEST_SAFE, "override");
        assert.equal(env.TERM_PROGRAM, "custom");
        assert.equal(env.TERM_PROGRAM_VERSION, lumine.application.getVersion());
        assert.equal(env.LUMINE_BRIDGE_PORT, "3100");
        assert.equal(env.COLORTERM, undefined);
      } finally {
        if (originalSafe === undefined) delete process.env.TERMINAL_TEST_SAFE;
        else process.env.TERMINAL_TEST_SAFE = originalSafe;
      }
    });

    it("deletes process launch variables by default", () => {
      assert.deepEqual(configSchema.terminal.properties.env.properties.deleteEnv.default, [
        "NODE_ENV",
        "NODE_OPTIONS",
        "WINDOW",
      ]);
    });

    it("lets the delete list remove COLORTERM", () => {
      lumine.config.set("terminal.terminal.env.deleteEnv", ["COLORTERM"]);
      assert.equal(element.getEnv().COLORTERM, undefined);
    });

    it("removes inherited MCP connection details without changing process.env", () => {
      let original = {
        LUMINE_BRIDGE_HOST: process.env.LUMINE_BRIDGE_HOST,
        LUMINE_BRIDGE_PORT: process.env.LUMINE_BRIDGE_PORT,
        LUMINE_BRIDGE_TOKEN: process.env.LUMINE_BRIDGE_TOKEN,
      };
      try {
        process.env.LUMINE_BRIDGE_HOST = "127.0.0.1";
        process.env.LUMINE_BRIDGE_PORT = "3000";
        process.env.LUMINE_BRIDGE_TOKEN = "secret";

        let env = element.getEnv();

        assert.equal(env.LUMINE_BRIDGE_HOST, undefined);
        assert.equal(env.LUMINE_BRIDGE_PORT, undefined);
        assert.equal(env.LUMINE_BRIDGE_TOKEN, undefined);
        assert.equal(process.env.LUMINE_BRIDGE_HOST, "127.0.0.1");
        assert.equal(process.env.LUMINE_BRIDGE_PORT, "3000");
        assert.equal(process.env.LUMINE_BRIDGE_TOKEN, "secret");
      } finally {
        for (let [key, value] of Object.entries(original)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    it("applies the user's override and delete settings after the MCP port", () => {
      lumine.config.set(
        "terminal.terminal.env.overrideEnv",
        JSON.stringify({ LUMINE_BRIDGE_PORT: "4321" }),
      );
      assert.equal(element.getEnv(3000).LUMINE_BRIDGE_PORT, "4321");

      lumine.config.set("terminal.terminal.env.deleteEnv", ["LUMINE_BRIDGE_PORT"]);
      assert.equal(element.getEnv(3000).LUMINE_BRIDGE_PORT, undefined);
    });
  });

  describe("getXtermOptions()", () => {
    it("uses a steady cursor", () => {
      assert.equal(element.getXtermOptions().cursorBlink, false);
    });

    it("keeps text readable against application-defined cell backgrounds", () => {
      assert.equal(element.getXtermOptions().minimumContrastRatio, 4.5);
    });

    it("applies the configured scrollback", () => {
      lumine.config.set("terminal.xterm.scrollback", 4321);
      assert.equal(element.getXtermOptions().scrollback, 4321);
    });

    it("lets additionalOptions override scrollback", () => {
      lumine.config.set("terminal.xterm.additionalOptions", `{ "scrollback": 99 }`);
      assert.equal(element.getXtermOptions().scrollback, 99);
    });

    it("lets additionalOptions override the minimum contrast ratio", () => {
      lumine.config.set("terminal.xterm.additionalOptions", `{ "minimumContrastRatio": 1 }`);
      assert.equal(element.getXtermOptions().minimumContrastRatio, 1);
    });
  });

  describe("showNotification()", () => {
    it("keeps diagnostic paths literal in the banner and below the global heading", (testContext) => {
      const detail = String.raw`Command: C:\Programs\[shell]\_launch <unknown>`;
      testContext.mock.method(lumine.notifications, "addError", () => {});
      element.showNotification("Failed to start terminal", "error", { detail, force: true });
      assert.deepEqual(
        lumine.notifications.addError.mock.calls.map((call) => call.arguments),
        [
          [
            "Failed to start terminal",
            {
              detail,
            },
          ],
        ],
      );
      const inlineDetail = element.querySelector(".terminal__notification-detail");
      assert.equal(inlineDetail.textContent, detail);
      assert.ok(inlineDetail.children.length === 0);
    });
    it("is gated by behavior.showNotifications, except when forced", (testContext) => {
      testContext.mock.method(lumine.notifications, "addInfo", () => {});
      element.showNotification("hello", "info");
      assert.ok(lumine.notifications.addInfo.mock.callCount() > 0);

      lumine.notifications.addInfo.mock.resetCalls();
      lumine.config.set("terminal.behavior.showNotifications", false);
      element.showNotification("hello", "info");
      assert.equal(lumine.notifications.addInfo.mock.callCount(), 0);

      element.showNotification("hello", "info", { force: true });
      assert.ok(lumine.notifications.addInfo.mock.callCount() > 0);
    });
  });

  describe("updateTheme()", () => {
    it("does not offer the retired Atom presets", () => {
      const values = configSchema.appearance.properties.theme.enum.map((entry) =>
        typeof entry === "string" ? entry : entry.value,
      );
      assert.ok(!values.includes("Atom Dark"));
      assert.ok(!values.includes("Atom Light"));
    });

    it("repaints when the resolved colors change", (testContext) => {
      testContext.mock.method(element, "flushXtermRender");
      lumine.config.set("terminal.appearance.theme", "Base16 Tomorrow Dark");
      element.updateTheme();
      assert.equal(element.terminal.options.theme.background, "#1d1f21");

      lumine.config.set("terminal.appearance.theme", "Base16 Tomorrow Light");
      element.updateTheme();
      assert.equal(element.terminal.options.theme.background, "#ffffff");
      assert.equal(element.style.backgroundColor, "rgb(255, 255, 255)");
      assert.ok(element.flushXtermRender.mock.callCount() > 0);
      assert.equal(
        element.terminal._core._renderService._renderDebouncer._animationFrame,
        undefined,
      );
    });

    it("leaves the glyph atlas alone when nothing moved", (testContext) => {
      lumine.config.set("terminal.appearance.theme", "Base16 Tomorrow Dark");
      element.updateTheme();

      testContext.mock.method(element, "setMainBackgroundColor");
      element.updateTheme();
      // Reapplying would also reassign `options.theme`, which makes xterm throw
      // away its glyph atlas and repaint the whole viewport.
      assert.equal(element.setMainBackgroundColor.mock.callCount(), 0);
    });
  });

  function provideLauncher(testContext) {
    const launcher = { open: testContext.mock.fn(), create: testContext.mock.fn() };
    const mockResult = {};
    launcher.open.mock.mockImplementation(async () => mockResult);
    const launcherLease = lumine.packages.serviceHub.provide("launcher", "1.0.0", launcher);
    return { launcher, launcherLease };
  }

  describe("activateLink()", () => {
    const { pathToFileURL, fileURLToPath } = require("url");
    const fs = require("node:fs/promises");
    const WEB_URI = "https://example.com/";
    let launcher, launcherLease, pane;

    beforeEach((testContext) => {
      ({ launcher, launcherLease } = provideLauncher(testContext));
      pane = lumine.workspace.getCenter().getActivePane();
      testContext.mock.method(lumine.workspace, "open", () => {});
    });

    afterEach(() => launcherLease.dispose());

    it("opens nothing and shows no notification on a plain click", async (testContext) => {
      testContext.mock.method(lumine.notifications, "addInfo", () => {});
      await element.activateLink({ ctrlKey: false, metaKey: false }, WEB_URI);
      assert.equal(lumine.notifications.addInfo.mock.callCount(), 0);
      assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    for (const platform of ["darwin", "linux", "win32"]) {
      it(`requires Alt and the primary button on ${platform}`, async () => {
        Object.defineProperty(process, "platform", { value: platform });
        for (const event of [
          { ctrlKey: true, button: 0 },
          { metaKey: true, button: 0 },
          { altKey: true, button: 1 },
          { altKey: true, button: 2 },
        ]) {
          assert.equal(await element.activateLink(event, WEB_URI), false);
        }
        assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
        assert.equal(await element.activateLink({ altKey: true, button: 0 }, WEB_URI), true);
        assert.deepEqual(
          lumine.shell.openExternal.mock.calls.map((call) => call.arguments),
          [[WEB_URI]],
        );
      });
    }

    it("does not declare the obsolete link modifier settings", () => {
      assert.equal(configSchema.behavior.properties.requireModifierToOpenUrls, undefined);
      assert.equal(configSchema.advanced.properties.warnAboutModifierWhenOpeningUrls, undefined);
    });

    it("ignores saved settings that previously allowed plain clicks", async () => {
      lumine.config.set("terminal.behavior.requireModifierToOpenUrls", false);
      lumine.config.set("terminal.advanced.warnAboutModifierWhenOpeningUrls", false);
      assert.equal(await element.activateLink({ button: 0 }, WEB_URI), false);
      assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
      assert.equal(await element.activateLink({ altKey: true, button: 0 }, WEB_URI), true);
      assert.deepEqual(
        lumine.shell.openExternal.mock.calls.map((call) => call.arguments),
        [[WEB_URI]],
      );
    });

    it("opens mailto links through the constrained external shell API", async () => {
      const uri = "mailto:issues@example.com";

      assert.equal(await element.activateLink({ altKey: true, button: 0 }, uri), true);
      assert.ok(
        lumine.shell.openExternal.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [uri]),
        ),
      );
    });

    it("warns and rejects unsupported OSC 8 protocols", async (testContext) => {
      testContext.mock.method(lumine.notifications, "addWarning", () => {});

      assert.equal(
        await element.activateLink({ altKey: true, button: 0 }, "javascript:alert(1)"),
        false,
      );
      assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          lumine.notifications.addWarning.mock.calls,
          [
            "Terminal cannot open this link protocol.",
            { detail: "javascript:", dismissable: true },
          ],
        ),
      );
    });

    it("warns when the operating system cannot open a web link", async (testContext) => {
      const error = new Error("no browser");
      const mockResult2 = Promise.reject(error);
      lumine.shell.openExternal.mock.mockImplementation(() => mockResult2);
      testContext.mock.method(lumine.notifications, "addWarning", () => {});

      assert.equal(await element.activateLink({ altKey: true, button: 0 }, WEB_URI), false);
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          lumine.notifications.addWarning.mock.calls,
          ["Terminal could not open the link.", { detail: error.message, dismissable: true }],
        ),
      );
    });

    it("chooses an opener for a file link", async () => {
      let filePath = path.join(tmpdir, "linked.txt");
      await fs.writeFile(filePath, "hello");
      let uri = pathToFileURL(filePath).href;
      assert.equal(await element.activateLink({ altKey: true, button: 0 }, uri), true);
      assert.deepEqual(
        launcher.open.mock.calls.map((call) => call.arguments),
        [
          [
            {
              path: fileURLToPath(uri),
              pane,
            },
          ],
        ],
      );
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
    });

    it("chooses an opener for a directory link", async () => {
      let uri = pathToFileURL(tmpdir).href;
      await element.activateLink({ altKey: true, button: 0 }, uri);
      assert.deepEqual(
        launcher.open.mock.calls.map((call) => call.arguments),
        [
          [
            {
              path: tmpdir,
              pane,
            },
          ],
        ],
      );
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("chooses an opener for a symlinked directory without replacing its path", async () => {
      // macOS hands out a symlinked `$TMPDIR`, so this is the ordinary case
      // there rather than an exotic one. `junction` is what lets the symlink
      // be created on Windows without elevation; POSIX ignores the type.
      let target = path.join(tmpdir, "target-dir");
      let link = path.join(tmpdir, "link-to-dir");
      await fs.mkdir(target);
      await fs.symlink(target, link, "junction");
      let uri = pathToFileURL(link).href;
      await element.activateLink({ altKey: true, button: 0 }, uri);
      assert.deepEqual(
        launcher.open.mock.calls.map((call) => call.arguments),
        [
          [
            {
              path: link,
              pane,
            },
          ],
        ],
      );
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("opens file links externally with Ctrl and Alt", async () => {
      const filePath = path.join(tmpdir, "linked.txt");
      await fs.writeFile(filePath, "hello");
      const uri = pathToFileURL(filePath).href;

      assert.equal(
        await element.activateLink({ ctrlKey: true, altKey: true, button: 0 }, uri),
        true,
      );

      assert.deepEqual(
        lumine.shell.openPath.mock.calls.map((call) => call.arguments),
        [[fileURLToPath(uri)]],
      );
      assert.equal(launcher.open.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("keeps Ctrl and Alt web links in the system browser", async () => {
      assert.equal(
        await element.activateLink({ ctrlKey: true, altKey: true, button: 0 }, WEB_URI),
        true,
      );

      assert.deepEqual(
        lumine.shell.openExternal.mock.calls.map((call) => call.arguments),
        [[WEB_URI]],
      );
      assert.equal(launcher.open.mock.callCount(), 0);
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
    });

    it("keeps Alt-Shift web links in the browser without revealing a filesystem path", async () => {
      assert.equal(
        await element.activateLink({ altKey: true, shiftKey: true, button: 0 }, WEB_URI),
        true,
      );

      assert.deepEqual(
        lumine.shell.openExternal.mock.calls.map((call) => call.arguments),
        [[WEB_URI]],
      );
      assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
      assert.equal(launcher.open.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("keeps Shift and Ctrl-Shift web links inactive", async () => {
      for (const event of [
        { shiftKey: true, button: 0 },
        { ctrlKey: true, shiftKey: true, button: 0 },
      ]) {
        assert.equal(await element.activateLink(event, WEB_URI), false);
      }
      assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
      assert.equal(launcher.open.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("reveals an OSC 8 directory link with Alt and Shift", async () => {
      const uri = pathToFileURL(tmpdir).href;

      assert.equal(
        await element.activateLink({ altKey: true, shiftKey: true, button: 0 }, uri),
        true,
      );

      assert.deepEqual(
        lumine.shell.showItemInFolder.mock.calls.map((call) => call.arguments),
        [[tmpdir]],
      );
      assert.equal(launcher.open.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("ignores a file link whose path does not exist", async () => {
      let uri = pathToFileURL(path.join(tmpdir, "no-such-file.txt")).href;
      await element.activateLink({ altKey: true, button: 0 }, uri);
      assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(launcher.open.mock.callCount(), 0);
    });

    it("ignores a malformed file link", async () => {
      // An encoded separator is the portable case: `fileURLToPath` rejects it
      // on every platform. The other candidates are not portable — a hosted
      // URI (`file://host/…`) is a valid UNC path on Windows, and a pathless
      // one normalizes to the root directory everywhere but Windows, where
      // there is no drive letter to resolve it against.
      await element.activateLink({ altKey: true, button: 0 }, "file:///a%2Fb");
      assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(launcher.open.mock.callCount(), 0);
    });

    it("is wired up as the terminal's OSC 8 link handler", async (testContext) => {
      let handler = element.terminal.options.linkHandler;
      assert.equal(handler.allowNonHttpProtocols, true);
      testContext.mock.method(element, "activateLink", () => {});
      let event = { altKey: true, button: 0 };
      handler.activate(event, WEB_URI, {});
      assert.ok(
        element.activateLink.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [event, WEB_URI]),
        ),
      );
    });
  });

  describe("activateLocalPathLink()", () => {
    let launcher, launcherLease, pane;

    beforeEach((testContext) => {
      ({ launcher, launcherLease } = provideLauncher(testContext));
      pane = lumine.workspace.getCenter().getActivePane();
      testContext.mock.method(lumine.workspace, "open", () => {});
    });

    afterEach(() => launcherLease.dispose());

    it("passes one-based compiler locations to the chooser as zero-based positions", async () => {
      let filePath = path.join(tmpdir, "diagnostic.js");
      await element.activateLocalPathLink({ altKey: true, button: 0 }, filePath, 12, 4);
      assert.deepEqual(
        launcher.open.mock.calls.map((call) => call.arguments),
        [
          [
            {
              path: filePath,
              pane,
              initialLine: 11,
              initialColumn: 3,
            },
          ],
        ],
      );
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
    });

    it("uses the first column when the compiler supplies only a line", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      await element.activateLocalPathLink({ altKey: true, button: 0 }, filePath, 12);

      assert.deepEqual(
        launcher.open.mock.calls.map((call) => call.arguments),
        [
          [
            {
              path: filePath,
              pane,
              initialLine: 11,
              initialColumn: 0,
            },
          ],
        ],
      );
    });

    it("opens files externally with Ctrl and Alt without interpreting their locations", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      await element.activateLocalPathLink(
        { ctrlKey: true, altKey: true, button: 0 },
        filePath,
        12,
        4,
      );

      assert.deepEqual(
        lumine.shell.openPath.mock.calls.map((call) => call.arguments),
        [[filePath]],
      );
      assert.equal(launcher.open.mock.callCount(), 0);
      assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("does not fall back to another action when the chooser is unavailable", async (testContext) => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      launcherLease.dispose();
      const dispatch = testContext.mock.method(lumine.commands, "dispatch");

      assert.equal(
        await element.activateLocalPathLink({ altKey: true, button: 0 }, filePath),
        false,
      );
      assert.equal(dispatch.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
    });

    it("keeps a dismissed Launcher request handled without opening the path", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      const mockResult3 = undefined;
      launcher.open.mock.mockImplementation(async () => mockResult3);

      assert.equal(
        await element.activateLocalPathLink({ altKey: true, button: 0 }, filePath),
        true,
      );

      assert.deepEqual(
        launcher.open.mock.calls.map((call) => call.arguments),
        [[{ path: filePath, pane }]],
      );
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
    });

    it("reveals local paths with Alt and Shift without invoking an opener", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      const event = { altKey: true, shiftKey: true, button: 0 };

      await element.activateLocalPathLink(event, filePath, 12, 4);
      await element.activateLocalPathLink(event, tmpdir);

      assert.deepEqual(
        lumine.shell.showItemInFolder.mock.calls.map((call) => call.arguments),
        [[filePath], [tmpdir]],
      );
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(launcher.open.mock.callCount(), 0);
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
    });

    it("uses the same Alt guard as web and OSC 8 links", async () => {
      let filePath = path.join(tmpdir, "diagnostic.js");
      for (const event of [
        { button: 0 },
        { ctrlKey: true, button: 0 },
        { metaKey: true, button: 0 },
        { shiftKey: true, button: 0 },
        { ctrlKey: true, shiftKey: true, button: 0 },
        { altKey: true, button: 2 },
      ]) {
        assert.equal(await element.activateLocalPathLink(event, filePath), false);
      }
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
      assert.equal(launcher.open.mock.callCount(), 0);
    });
  });

  describe("links with the open-external service", () => {
    let service, serviceDisposable, launcher, launcherLease, pane;

    beforeEach((testContext) => {
      ({ launcher, launcherLease } = provideLauncher(testContext));
      pane = lumine.workspace.getCenter().getActivePane();
      service = { openExternal: testContext.mock.fn(), showInFolder: testContext.mock.fn() };
      const mockResult4 = Promise.resolve("");
      service.openExternal.mock.mockImplementation(() => mockResult4);
      const mockResult5 = Promise.resolve("");
      service.showInFolder.mock.mockImplementation(() => mockResult5);
      serviceDisposable = TerminalPackage.consumeOpenExternal(service);
      testContext.mock.method(lumine.workspace, "open", () => {});
    });

    afterEach(() => {
      serviceDisposable.dispose();
      launcherLease.dispose();
    });

    it("opens detected directories through registered external handlers", async () => {
      assert.equal(
        await element.activateLocalPathLink({ ctrlKey: true, altKey: true, button: 0 }, tmpdir),
        true,
      );
      assert.deepEqual(
        service.openExternal.mock.calls.map((call) => call.arguments),
        [[tmpdir]],
      );
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("routes OSC 8 directory links through the same external handlers", async () => {
      const { pathToFileURL } = require("url");

      await element.activateLink(
        { ctrlKey: true, altKey: true, button: 0 },
        pathToFileURL(tmpdir).href,
      );

      assert.deepEqual(
        service.openExternal.mock.calls.map((call) => call.arguments),
        [[tmpdir]],
      );
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
    });

    it("opens detected files through the external handlers with Ctrl and Alt", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");

      await element.activateLocalPathLink(
        { ctrlKey: true, altKey: true, button: 0 },
        filePath,
        12,
        4,
      );

      assert.deepEqual(
        service.openExternal.mock.calls.map((call) => call.arguments),
        [[filePath]],
      );
      assert.equal(service.showInFolder.mock.callCount(), 0);
      assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(launcher.open.mock.callCount(), 0);
    });

    it("uses the system fallback after the service is withdrawn", async () => {
      serviceDisposable.dispose();
      const filePath = path.join(tmpdir, "diagnostic.js");

      const event = { ctrlKey: true, altKey: true, button: 0 };
      await element.activateLocalPathLink(event, tmpdir);
      await element.activateLocalPathLink(event, filePath);

      assert.deepEqual(
        lumine.shell.openPath.mock.calls.map((call) => call.arguments),
        [[tmpdir], [filePath]],
      );
      assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
      assert.equal(service.openExternal.mock.callCount(), 0);
      assert.equal(service.showInFolder.mock.callCount(), 0);
    });

    it("reveals files through the current external service with Alt and Shift", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");

      await element.activateLocalPathLink({ altKey: true, shiftKey: true, button: 0 }, filePath);

      assert.deepEqual(
        service.showInFolder.mock.calls.map((call) => call.arguments),
        [[filePath]],
      );
      assert.equal(service.openExternal.mock.callCount(), 0);
      assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
      assert.equal(launcher.open.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("keeps editor navigation and web links independent of external path handlers", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      const webUri = "https://example.com/";

      await element.activateLocalPathLink({ altKey: true, button: 0 }, filePath, 12, 4);
      await element.activateLink({ altKey: true, button: 0 }, webUri);

      assert.deepEqual(
        launcher.open.mock.calls.map((call) => call.arguments),
        [
          [
            {
              path: filePath,
              pane,
              initialLine: 11,
              initialColumn: 3,
            },
          ],
        ],
      );
      assert.deepEqual(
        lumine.shell.openExternal.mock.calls.map((call) => call.arguments),
        [[webUri]],
      );
      assert.equal(service.openExternal.mock.callCount(), 0);
      assert.equal(service.showInFolder.mock.callCount(), 0);
    });

    it("requires Ctrl, Alt and the primary button before calling external handlers", async () => {
      for (const event of [
        { button: 0 },
        { ctrlKey: true, button: 0 },
        { ctrlKey: true, altKey: true, button: 2 },
      ]) {
        assert.equal(await element.activateLocalPathLink(event, tmpdir), false);
      }

      assert.equal(await element.activateLocalPathLink({ altKey: true, button: 0 }, tmpdir), true);

      assert.equal(service.openExternal.mock.callCount(), 0);
      assert.equal(service.showInFolder.mock.callCount(), 0);
      assert.deepEqual(
        launcher.open.mock.calls.map((call) => call.arguments),
        [
          [
            {
              path: tmpdir,
              pane,
            },
          ],
        ],
      );
    });
  });

  describe("clipboard keyboard conventions", () => {
    it("leaves the platform copy keystroke for Lumine instead of writing a control character", (testContext) => {
      let onKey = testContext.mock.fn();
      element.terminal.onKey(onKey);
      testContext.mock.method(lumine.clipboard, "write", () => {});
      let isDarwin = process.platform === "darwin";
      let event = new KeyboardEvent("keydown", {
        key: isDarwin ? "c" : "C",
        code: "KeyC",
        ctrlKey: !isDarwin,
        metaKey: isDarwin,
        shiftKey: !isDarwin,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperties(event, {
        keyCode: { value: 67 },
        which: { value: 67 },
      });

      element.terminal.textarea.dispatchEvent(event);

      assert.equal(onKey.mock.callCount(), 0);
      assert.equal(event.defaultPrevented, true);
      assert.ok(lumine.clipboard.write.mock.callCount() > 0);
    });
  });

  describe("workspace picker keyboard conventions", () => {
    let leases;

    beforeEach(() => {
      leases = [];
      globalThis.attachToDOM(lumine.workspace.getElement());
      lumine.workspace.getElement().appendChild(element);
    });

    afterEach(() => {
      for (const lease of leases) lease.dispose();
    });

    function key({ key, code, keyCode, shiftKey = false, platformModifier = false }) {
      const darwin = platformModifier && process.platform === "darwin";
      const event = new KeyboardEvent("keydown", {
        key,
        code,
        ctrlKey: !darwin,
        metaKey: darwin,
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperties(event, {
        keyCode: { value: keyCode },
        which: { value: keyCode },
      });
      element.terminal.textarea.dispatchEvent(event);
      return event;
    }

    for (const [command, shortcut, event] of [
      ["launcher:open", "cmdorctrl-o", { key: "o", code: "KeyO", keyCode: 79 }],
      [
        "launcher:new",
        "cmdorctrl-shift-n",
        { key: "N", code: "KeyN", keyCode: 78, shiftKey: true },
      ],
    ]) {
      it(`routes ${command} from the actual xterm textarea without sending it to the shell`, (testContext) => {
        const handler = testContext.mock.fn();
        const input = testContext.mock.fn();
        leases.push(
          lumine.commands.add("lumine-workspace", { [command]: handler }),
          lumine.keymaps.add("terminal-picker-spec", {
            "lumine-workspace": { [shortcut]: command },
          }),
          element.terminal.onData(input),
        );

        key({ ...event, platformModifier: true });

        assert.equal(handler.mock.callCount(), 1);
        assert.equal(input.mock.callCount(), 0);
      });
    }

    it("keeps configured terminal commands ahead of shell control characters", (testContext) => {
      const handler = testContext.mock.fn();
      const input = testContext.mock.fn();
      leases.push(
        lumine.commands.add("terminal-view", { "terminal:spec": handler }),
        lumine.keymaps.add("terminal-priority-spec", {
          "terminal-view": { "ctrl-e": "terminal:spec" },
        }),
        element.terminal.onData(input),
      );

      key({ key: "e", code: "KeyE", keyCode: 69 });

      assert.equal(handler.mock.callCount(), 1);
      assert.equal(input.mock.callCount(), 0);
    });

    it("keeps ordinary Ctrl+C available to the shell", (testContext) => {
      const input = testContext.mock.fn();
      leases.push(element.terminal.onData(input));

      key({ key: "c", code: "KeyC", keyCode: 67 });

      assert.ok(input.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["\u0003"])));
    });
  });

  describe("createTerminal() addon", () => {
    const { WebLinksAddon } = require("@xterm/addon-web-links");
    const { WebglAddon } = require("@xterm/addon-webgl");
    const { ImageAddon } = require("@xterm/addon-image");
    const { ShellIntegrationAddon } = require("../../lib/shell-integration");
    const { LocalPathLinkProvider } = require("../../lib/link-detection/provider");

    beforeEach((testContext) => {
      testContext.mock.method(Terminal.prototype, "loadAddon");
      testContext.mock.method(Terminal.prototype, "registerLinkProvider");
    });

    afterEach(() => {
      Terminal.prototype.loadAddon.mock.resetCalls();
      Terminal.prototype.registerLinkProvider.mock.resetCalls();
    });

    describe("shell integration", () => {
      it("loads the OSC 633 addon when enabled", async (testContext) => {
        lumine.config.set("terminal.shellIntegration.enabled", true);
        await createElement(testContext);
        assert.equal(
          Terminal.prototype.loadAddon.mock.calls.some(
            (call) => call.arguments[0] instanceof ShellIntegrationAddon,
          ),
          true,
        );
      });

      it("keeps the parser available when disabled so a restart can enable injection", async (testContext) => {
        lumine.config.set("terminal.shellIntegration.enabled", false);
        await createElement(testContext);
        assert.equal(
          Terminal.prototype.loadAddon.mock.calls.some(
            (call) => call.arguments[0] instanceof ShellIntegrationAddon,
          ),
          true,
        );
      });

      it("launches a supported shell with injected arguments and a nonce", async (testContext) => {
        const shell = path.join(tmpdir, process.platform === "win32" ? "bash.exe" : "bash");
        lumine.config.set("terminal.terminal.shell", shell);
        lumine.config.set("terminal.terminal.args", []);
        lumine.config.set("terminal.shellIntegration.enabled", true);
        const terminalElement = await createElement(testContext);
        assert.equal(terminalElement.pty.options.file, shell);
        assert.equal(terminalElement.pty.options.args[0], "--init-file");
        assert.equal(terminalElement.pty.options.options.env.LUMINE_TERMINAL_INJECTION, "1");
        assert.match(
          terminalElement.pty.options.options.env.LUMINE_TERMINAL_NONCE,
          /^[0-9a-f-]{36}$/i,
        );
      });

      it("preserves custom arguments by declining injection", async (testContext) => {
        const shell = path.join(tmpdir, process.platform === "win32" ? "bash.exe" : "bash");
        const args = ["-c", "echo hi"];
        lumine.config.set("terminal.terminal.shell", shell);
        lumine.config.set("terminal.terminal.args", args);
        const terminalElement = await createElement(testContext);
        assert.deepEqual(terminalElement.pty.options.args, args);
        assert.equal(terminalElement.pty.options.options.env.LUMINE_TERMINAL_NONCE, undefined);
      });
    });

    describe("local path detection", () => {
      it("registers the provider when enabled", async (testContext) => {
        lumine.config.set("terminal.xterm.localPathDetection", true);
        await createElement(testContext);
        assert.equal(
          Terminal.prototype.registerLinkProvider.mock.calls.some(
            (call) => call.arguments[0] instanceof LocalPathLinkProvider,
          ),
          true,
        );
      });

      it("does not register the provider when disabled", async (testContext) => {
        lumine.config.set("terminal.xterm.localPathDetection", false);
        await createElement(testContext);
        assert.equal(
          Terminal.prototype.registerLinkProvider.mock.calls.some(
            (call) => call.arguments[0] instanceof LocalPathLinkProvider,
          ),
          false,
        );
      });
    });

    describe("web-links", () => {
      it("is enabled if configured as such", async (testContext) => {
        lumine.config.set("terminal.xterm.webLinks", true);
        await createElement(testContext);
        let wasAdded = Terminal.prototype.loadAddon.mock.calls.some((call) => {
          return call.arguments[0] instanceof WebLinksAddon;
        });
        assert.equal(wasAdded, true);
      });

      it("is disabled if configured as such", async (testContext) => {
        lumine.config.set("terminal.xterm.webLinks", false);
        await createElement(testContext);
        let wasAdded = Terminal.prototype.loadAddon.mock.calls.some((call) => {
          return call.arguments[0] instanceof WebLinksAddon;
        });
        assert.equal(wasAdded, false);
      });
    });

    describe("webgl", () => {
      function stubWebglContext(testContext) {
        let loseContext = testContext.mock.fn();
        let context = {
          getExtension: testContext.mock.fn((name) =>
            name === "WEBGL_lose_context" ? { loseContext } : null,
          ),
        };
        testContext.mock.method(WebglAddon.prototype, "activate", function () {
          this._renderer = { _gl: context, _charAtlas: undefined };
        });
        return { context, loseContext };
      }

      function loadedWebglAddon() {
        return Terminal.prototype.loadAddon.mock.calls.find(
          (call) => call.arguments[0] instanceof WebglAddon,
        )?.arguments[0];
      }

      it("is enabled if configured as such", async (testContext) => {
        lumine.config.set("terminal.xterm.webgl", true);
        await createElement(testContext);
        let wasAdded = Terminal.prototype.loadAddon.mock.calls.some((call) => {
          return call.arguments[0] instanceof WebglAddon;
        });
        assert.equal(wasAdded, true);
      });

      it("is disabled if configured as such", async (testContext) => {
        lumine.config.set("terminal.xterm.webgl", false);
        await createElement(testContext);
        let wasAdded = Terminal.prototype.loadAddon.mock.calls.some((call) => {
          return call.arguments[0] instanceof WebglAddon;
        });
        assert.equal(wasAdded, false);
      });

      it("renders output in the DOM and forwards input when no WebGL2 context is available", async (testContext) => {
        const getContext = HTMLCanvasElement.prototype.getContext;
        const contexts = testContext.mock.method(
          HTMLCanvasElement.prototype,
          "getContext",
          function (type, options) {
            return type === "webgl2" ? null : getContext.call(this, type, options);
          },
        );
        const view = await createElement(testContext);
        assert.equal(
          contexts.mock.calls.map((call) => call.arguments).some(([type]) => type === "webgl2"),
          true,
        );
        const rows = view.querySelector(".xterm-rows");
        assert.ok(rows);
        await writeOutput(view.terminal, "DOM ready");
        await window.waitForFrames(() => rows.textContent.includes("DOM ready"));
        const input = testContext.mock.method(view.pty, "write", () => {});
        view.terminal.input("ping", true);
        assert.ok(input.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["ping"])));
      });

      it("releases a partially initialized context and reports the setup error once", async (testContext) => {
        const loseContext = testContext.mock.fn();
        const error = new Error("Cannot subscribe to context loss");
        testContext.mock.method(WebglAddon.prototype, "activate", function () {
          this._renderer = {
            _gl: { getExtension: () => ({ loseContext }) },
            _charAtlas: undefined,
          };
          this.onContextLoss = () => {
            throw error;
          };
        });
        const warn = testContext.mock.method(console, "warn", () => {});
        const view = await createElement(testContext);
        assert.ok(
          warn.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [
              "Terminal could not initialize its WebGL renderer:",
              error,
            ]),
          ),
        );
        assert.ok(view.querySelector(".xterm-rows"));
        assert.equal(loseContext.mock.callCount(), 1);
        view.destroy();
        assert.equal(loseContext.mock.callCount(), 1);
      });

      it("releases the WebGL context after terminal disposal", async (testContext) => {
        let { loseContext } = stubWebglContext(testContext);
        let terminalElement = await createElement(testContext);
        let order = [];
        let dispose = terminalElement.terminal.dispose;
        testContext.mock.method(terminalElement.terminal, "dispose", function () {
          order.push("dispose");
          return dispose.call(this);
        });
        loseContext.mock.mockImplementation(() => order.push("lose-context"));

        terminalElement.destroy();

        assert.equal(loseContext.mock.callCount(), 1);
        assert.deepEqual(order, ["dispose", "lose-context"]);
      });

      it("does not lose an already-lost context again", async (testContext) => {
        let { context } = stubWebglContext(testContext);
        await createElement(testContext);
        let addon = loadedWebglAddon();

        addon._onContextLoss.fire();

        assert.equal(context.getExtension.mock.callCount(), 0);
      });

      it("tolerates a missing private renderer or context-loss extension", async (testContext) => {
        let renderers = [undefined, { _gl: { getExtension: () => null }, _charAtlas: undefined }];
        testContext.mock.method(WebglAddon.prototype, "activate", function () {
          this._renderer = renderers.shift();
        });
        let withoutRenderer = await createElement(testContext);
        assert.doesNotThrow(() => withoutRenderer.destroy());

        let withoutExtension = await createElement(testContext);
        assert.doesNotThrow(() => withoutExtension.destroy());
      });
    });

    describe("images", () => {
      function loadedImageAddon() {
        let call = Terminal.prototype.loadAddon.mock.calls.find(
          (call) => call.arguments[0] instanceof ImageAddon,
        );
        return call?.arguments[0];
      }

      it("is enabled if configured as such", async (testContext) => {
        lumine.config.set("terminal.xterm.images", true);
        await createElement(testContext);
        assert.notEqual(loadedImageAddon(), undefined);
      });

      it("is disabled if configured as such", async (testContext) => {
        lumine.config.set("terminal.xterm.images", false);
        await createElement(testContext);
        assert.equal(loadedImageAddon(), undefined);
      });

      it("takes its storage limit from the config", async (testContext) => {
        lumine.config.set("terminal.xterm.images", true);
        lumine.config.set("terminal.xterm.imageStorageLimit", 42);
        await createElement(testContext);
        assert.equal(loadedImageAddon().storageLimit, 42);
      });

      it("follows the storage limit as it changes", async (testContext) => {
        lumine.config.set("terminal.xterm.images", true);
        lumine.config.set("terminal.xterm.imageStorageLimit", 42);
        await createElement(testContext);
        lumine.config.set("terminal.xterm.imageStorageLimit", 8);
        assert.equal(loadedImageAddon().storageLimit, 8);
      });
    });
  });

  describe("restartPtyProcess()", () => {
    it("retires the old route once before awaiting the replacement directory", async (testContext) => {
      const previous = element.pty;
      const directory = Promise.withResolvers();
      const getCwdResult = directory.promise;
      testContext.mock.method(element, "getCwd", () => getCwdResult);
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
      let resolveCwd;
      let cwd = new Promise((resolve) => (resolveCwd = resolve));
      const getCwdResult2 = cwd;
      testContext.mock.method(element, "getCwd", () => getCwdResult2);

      let first = element.restartPtyProcess();
      let second = element.restartPtyProcess();
      assert.equal(second, first);

      resolveCwd(tmpdir);
      await first;
      assert.equal(element.isPtyProcessRunning(), true);
    });

    it("allows retry after a rejected restart", async (testContext) => {
      testContext.mock.method(
        element,
        "getCwd",
        (
          (values) => () =>
            values.shift()
        )([Promise.reject(new Error("cwd failed")), Promise.resolve(tmpdir)]),
      );

      await assert.rejects(
        element.restartPtyProcess(),
        (error) => error instanceof Error && error.message === "cwd failed",
      );
      await element.restartPtyProcess();
      assert.equal(element.isPtyProcessRunning(), true);
    });

    it("does not launch another worker after destruction during an await", async (testContext) => {
      let resolveCwd;
      let cwd = new Promise((resolve) => (resolveCwd = resolve));
      const getCwdResult3 = cwd;
      testContext.mock.method(element, "getCwd", () => getCwdResult3);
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
      const proposeDimensionsResult = geometry;
      testContext.mock.method(
        FitAddon.prototype,
        "proposeDimensions",
        () => proposeDimensionsResult,
      );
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
      let serviceDisposable = TerminalPackage.consumeMcpBridge(service);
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
      let serviceDisposable = TerminalPackage.consumeMcpBridge(service);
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
      assert.ok(resize.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [123, 45])));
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

    it("writes output straight through when no resize is pending", async (testContext) => {
      // Element creation leaves a debounced PTY resize — and so possibly a
      // repaint hold — pending; let both settle before asserting on the
      // direct path.
      await wait(800);
      let write = testContext.mock.method(element.terminal, "write", () => {});
      element.pty.emitter.emit("data", "plain output");
      assert.ok(
        write.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["plain output"])),
      );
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
  });
});

describe("Pty", () => {
  let workerProcesses;

  function spawnMessages(workerProcess) {
    return workerProcess.stdin.write.mock.calls
      .map((call) => call.arguments)
      .map(([raw]) => JSON.parse(raw))
      .filter((message) => message.type === "spawn");
  }

  beforeEach((testContext) => {
    workerProcesses = [];
    PtyHost.releaseShared();
    testContext.mock.method(PtyHost.prototype, "spawn", () => {
      let workerProcess = createMockWorkerProcess();
      workerProcesses.push(workerProcess);
      return workerProcess;
    });
    const readyResult3 = Promise.resolve();
    testContext.mock.method(Pty.prototype, "ready", () => readyResult3);
  });

  afterEach(() => {
    PtyHost.releaseShared();
  });

  // Booting a host costs a whole Node startup and depends on nothing about the
  // shell, so a caller must be able to pay it before it knows the cwd or the
  // environment.
  it("attaches to a host without being told which shell to run", async () => {
    let pty = new Pty();
    await pty.booted();
    assert.ok(PtyHost.prototype.spawn.mock.callCount() > 0);
    assert.equal(pty.launched, false);
    assert.ok(spawnMessages(workerProcesses[0]).length === 0);
  });

  it("asks for the shell when ::launch is called", async () => {
    let pty = new Pty();
    await pty.launch({ file: "sh", args: [], options: {} });
    assert.equal(pty.launched, true);
    let [spawned] = spawnMessages(workerProcesses[0]);
    assert.equal(spawned.payload.file, "sh");
    // Every message carries the session it belongs to, which is what lets one
    // worker serve several terminals.
    assert.equal(spawned.id, pty.id);
  });

  // `start` decides whether to launch the shell it was constructed with only
  // after awaiting the boot, by which point a caller may have launched one
  // itself. Asking twice runs two shells inside the one terminal, which reads
  // as the output arriving doubled and landing in the wrong places.
  it("runs one shell when ::launch races the boot it was constructed with", async () => {
    let pty = new Pty({ file: "sh", args: [], options: {} });
    await pty.launch({ file: "sh", args: [], options: {} });
    // Let `start` resume past its own await and reach its launch decision.
    await null;
    await null;

    assert.equal(spawnMessages(workerProcesses[0]).length, 1);
  });

  describe("host sharing", () => {
    it("settles a session closed before boot without cancelling a sibling", async () => {
      const first = new Pty();
      const second = new Pty();
      const booted = first.booted();
      first.kill();
      await assert.rejects(
        booted,
        (error) => error instanceof Error && /closed before readiness/.test(error.message),
      );
      await second.booted();
      assert.equal(second.host.destroyed, false);
    });

    it("settles every first-output waiter on close and ignores writes from the old session", async () => {
      Pty.prototype.ready.mock.restore();
      const session = new Pty();
      const launching = session.launch({ file: "mock" });
      await session.booted();
      const waiting = session.ready();
      session.kill();
      const writes = session.process.stdin.write.mock.callCount();
      session.write("late");
      session.resize(120, 40);
      assert.equal(session.process.stdin.write.mock.callCount(), writes);
      await assert.rejects(
        waiting,
        (error) => error instanceof Error && /closed before readiness/.test(error.message),
      );
      await assert.rejects(
        launching,
        (error) => error instanceof Error && /closed before readiness/.test(error.message),
      );
    });

    it("shares one launch and detaches the exited shell before later host messages", async (testContext) => {
      const session = new Pty();
      const first = session.launch({ file: "one" });
      const second = session.launch({ file: "two" });
      assert.equal(first, second);
      await first;
      const messages = spawnMessages(session.process);
      assert.equal(messages.length, 1);
      assert.equal(messages[0].payload.file, "one");
      const exited = testContext.mock.fn();
      const data = testContext.mock.fn();
      session.onExit(exited);
      session.onData(data);
      const emit = (type, payload) =>
        session.process.stdout.emit("data", { id: session.id, type, payload });
      emit("exit", { exitCode: 0 });
      emit("exit", { exitCode: 1 });
      emit("data", "late");
      assert.deepEqual(
        exited.mock.calls.map((call) => call.arguments),
        [[0]],
      );
      assert.equal(data.mock.callCount(), 0);
      assert.equal(session.destroyed, true);
      assert.equal(session.host.destroyed, false);
    });

    it("runs every session on one worker by default", async () => {
      let first = new Pty();
      let second = new Pty();
      await Promise.all([first.booted(), second.booted()]);

      assert.equal(workerProcesses.length, 1);
      assert.equal(first.host, second.host);
      assert.notEqual(first.id, second.id);
    });

    it("gives a session its own worker when asked", async () => {
      let shared = new Pty();
      let isolated = new Pty(undefined, { dedicated: true });
      await Promise.all([shared.booted(), isolated.booted()]);

      assert.equal(workerProcesses.length, 2);
      assert.notEqual(isolated.host, shared.host);
    });

    // Killing one terminal must leave the others alone, which is the whole
    // hazard of sharing a process between them.
    it("keeps the shared worker alive when one session is killed", async () => {
      let first = new Pty();
      let second = new Pty();
      await Promise.all([first.launch({ file: "sh" }), second.launch({ file: "sh" })]);

      first.kill();

      assert.equal(first.host.destroyed, false);
      assert.equal(workerProcesses[0].stdin.end.mock.callCount(), 0);
      assert.equal(second.host.destroyed, false);
    });

    // A worker of its own has nothing left to do once its one session is gone,
    // and the worker only exits when its stdin closes.
    it("ends a dedicated worker once its session is killed", async () => {
      let pty = new Pty(undefined, { dedicated: true });
      await pty.launch({ file: "sh" });

      pty.kill();

      assert.equal(pty.host.destroyed, true);
      assert.ok(workerProcesses[0].stdin.end.mock.callCount() > 0);
    });

    it("ends the shared worker when it is released", async () => {
      let pty = new Pty();
      await pty.booted();

      PtyHost.releaseShared();

      assert.equal(pty.host.destroyed, true);
      assert.ok(workerProcesses[0].stdin.end.mock.callCount() > 0);
    });
  });

  // A worker can die on its own; `error` on the child process covers only a
  // spawn that never happened. A host that does not notice goes on reporting
  // itself as booted, and every terminal opened afterwards writes its `spawn`
  // into a closed stdin and waits out the readiness timeout instead.
  describe("a worker that dies", () => {
    it("allocates a fresh host when an error handler immediately reopens a session", async () => {
      const old = new Pty();
      await old.booted();
      let replacement;
      old.onError(() => {
        replacement = new Pty();
      });
      old.process.emit("exit", 1, null);
      await replacement.booted();
      assert.notEqual(replacement.host, old.host);
      assert.equal(replacement.destroyed, false);
      assert.equal(replacement.host.destroyed, false);
    });

    it("stops being handed to new sessions", async () => {
      let pty = new Pty();
      await pty.booted();
      assert.equal(PtyHost.hasShared(), true);

      pty.process.emit("exit", 1, null);

      assert.equal(pty.host.destroyed, true);
      assert.equal(PtyHost.hasShared(), false);
      assert.equal(pty.process.kill.mock.callCount(), 0);

      let next = new Pty();
      await next.booted();
      assert.equal(workerProcesses.length, 2);
      assert.notEqual(next.host, pty.host);
    });

    it("tells every session running on it", async () => {
      let first = new Pty();
      let second = new Pty();
      await Promise.all([first.booted(), second.booted()]);
      let errors = [];
      first.onError((error) => errors.push(error));
      second.onError((error) => errors.push(error));

      first.process.emit("exit", 1, null);

      assert.equal(errors.length, 2);
      assert.ok(errors[0].message.includes("code 1"));
    });

    // The worker's crash handler writes its diagnostic to stderr and exits at
    // once, so this is the only account of what went wrong.
    it("reports what the worker wrote before it died", async () => {
      let pty = new Pty();
      await pty.booted();
      let error;
      pty.onError((e) => (error = e));

      pty.process.stderr.emit("data", {
        type: "stderr",
        payload: '{"message":"read EIO"}',
      });
      pty.process.emit("exit", 1, null);

      assert.ok(error.message.includes("read EIO"));
    });

    // Deliberate teardown ends the process too, and has nothing to report.
    it("stays quiet when the host was ended on purpose", async () => {
      let pty = new Pty();
      await pty.booted();
      let errors = [];
      pty.onError((error) => errors.push(error));

      PtyHost.releaseShared();
      pty.process.emit("exit", 0, null);

      assert.ok(errors.length === 0);
    });
  });

  // `node-pty` leaves the shell's children running on Windows, so killing a
  // session has to sweep them itself.
  describe("killing a session on Windows", () => {
    let savedPlatform = process.platform;

    beforeEach(() => {
      Object.defineProperty(process, "platform", { value: "win32" });
    });

    afterEach(() => {
      Object.defineProperty(process, "platform", { value: savedPlatform });
    });

    async function launchedPty(pid = 4242, hostOptions) {
      let pty = new Pty(undefined, hostOptions);
      await pty.launch({ file: "cmd.exe" });
      // What the shell reports once it is running, and the root of the tree
      // the sweep is about.
      pty.meta.pid = pid;
      return pty;
    }

    function killMessages(worker) {
      return worker.stdin.write.mock.calls
        .map((call) => call.arguments)
        .map(([raw]) => JSON.parse(raw))
        .filter((message) => message.type === "kill");
    }

    // A program that spawns its own helpers leaves more than one level behind,
    // which is as much as enumerating the shell's own children ever reached.
    it("takes the whole tree beneath the shell and ignores a nonzero helper exit", async (testContext) => {
      let pty = await launchedPty();
      let sibling = await launchedPty(4243);
      const helper = new EventEmitter();
      const spawn = testContext.mock.method(childProcess, "spawn", () => {
        pty.kill();
        pty.forceKill();
        return helper;
      });
      const report = testContext.mock.method(require("../../lib/log"), "error", () => {});
      const data = testContext.mock.fn();
      pty.onData(data);

      pty.kill();
      assert.equal(pty.destroyed, true);
      assert.deepEqual(killMessages(pty.process), []);
      pty.process.stdout.emit("data", { type: "data", id: pty.id, payload: "late" });
      assert.equal(data.mock.callCount(), 0);
      helper.emit("close", 1, null);

      assert.deepEqual(
        spawn.mock.calls.map((call) => call.arguments),
        [["taskkill", ["/PID", "4242", "/T", "/F"], { windowsHide: true, stdio: "ignore" }]],
      );
      assert.deepEqual(killMessages(pty.process), [{ type: "kill", id: pty.id, payload: {} }]);
      assert.equal(sibling.destroyed, false);
      assert.equal(sibling.host.destroyed, false);
      assert.equal(report.mock.callCount(), 0);
      sibling.forceKill();
    });

    it("retires an active session when its shared host ends and waits for every sweep", async (testContext) => {
      const first = await launchedPty();
      const second = await launchedPty(4243);
      const firstHelper = new EventEmitter();
      const secondHelper = new EventEmitter();
      const workers = [firstHelper, secondHelper];
      testContext.mock.method(childProcess, "spawn", () => workers.shift());
      const oldWorker = first.process;

      first.kill();
      assert.equal(second.destroyed, false);
      PtyHost.releaseShared();
      assert.equal(second.destroyed, true);
      assert.equal(first.host.destroyed, true);
      assert.equal(oldWorker.stdin.end.mock.callCount(), 0);
      assert.equal(oldWorker.kill.mock.callCount(), 0);

      const next = new Pty();
      await next.booted();
      assert.notEqual(next.host, first.host);

      firstHelper.emit("close", 0, null);
      assert.deepEqual(killMessages(oldWorker), [{ type: "kill", id: first.id, payload: {} }]);
      assert.equal(oldWorker.kill.mock.callCount(), 0);
      secondHelper.emit("close", 0, null);
      assert.deepEqual(killMessages(oldWorker), [
        { type: "kill", id: first.id, payload: {} },
        { type: "kill", id: second.id, payload: {} },
      ]);
      assert.equal(oldWorker.stdin.end.mock.callCount(), 1);
      assert.equal(oldWorker.kill.mock.callCount(), 1);
      assert.equal(next.host.destroyed, false);
    });

    it("stops a stuck sweep and releases a dedicated worker at the deadline", async (testContext) => {
      const pty = await launchedPty(4242, { dedicated: true });
      const helper = new EventEmitter();
      helper.kill = testContext.mock.fn();
      const spawnResult = helper;
      testContext.mock.method(childProcess, "spawn", () => spawnResult);
      const timer = { unref() {} };
      const setTimeoutResult = timer;
      const schedule = testContext.mock.method(timers, "setTimeout", () => setTimeoutResult);
      const cancel = testContext.mock.method(timers, "clearTimeout", () => {});

      pty.kill();
      assert.equal(pty.destroyed, true);
      assert.equal(pty.process.kill.mock.callCount(), 0);
      assert.deepEqual(killMessages(pty.process), []);

      const deadlines = schedule.mock.calls
        .map((call) => call.arguments)
        .filter(([, milliseconds]) => milliseconds === 2000);
      assert.equal(deadlines.length, 1);
      deadlines[0]?.[0]();
      assert.ok(cancel.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [timer])));
      assert.equal(helper.kill.mock.callCount(), 1);
      assert.equal(pty.process.kill.mock.callCount(), 1);
      helper.emit("close", 0, null);
      assert.deepEqual(killMessages(pty.process), [{ type: "kill", id: pty.id, payload: {} }]);
      assert.equal(pty.process.kill.mock.callCount(), 1);
    });

    it("keeps a shared worker through a failed sweep until its other session closes", async (testContext) => {
      const first = await launchedPty();
      const second = await launchedPty(4243);
      const worker = first.process;
      const helper = new EventEmitter();
      const spawn = testContext.mock.method(childProcess, "spawn", (_, args) => {
        if (args[1] === "4242") throw new Error("ENOENT");
        return helper;
      });

      PtyHost.releaseShared();
      assert.equal(spawn.mock.callCount(), 2);
      assert.deepEqual(killMessages(worker), [{ type: "kill", id: first.id, payload: {} }]);
      assert.equal(worker.stdin.end.mock.callCount(), 0);
      assert.equal(worker.kill.mock.callCount(), 0);

      helper.emit("close", 0, null);
      assert.deepEqual(
        killMessages(worker).map((message) => message.id),
        [first.id, second.id],
      );
      assert.equal(worker.stdin.end.mock.callCount(), 1);
      assert.equal(worker.kill.mock.callCount(), 1);
      assert.equal(spawn.mock.callCount(), 2);
    });

    it("leaves the tree alone on every other platform", async (testContext) => {
      let pty = await launchedPty();
      Object.defineProperty(process, "platform", { value: "linux" });
      const spawn = testContext.mock.method(childProcess, "spawn", () => {});

      pty.kill();

      assert.equal(spawn.mock.callCount(), 0);
    });

    // Without a shell there is no tree, and a sweep with no root is a
    // `taskkill` aimed at nothing.
    it("sweeps nothing when the shell never reported a pid", async (testContext) => {
      let pty = await launchedPty();
      delete pty.meta.pid;
      const spawn = testContext.mock.method(childProcess, "spawn", () => {});

      pty.kill();

      assert.equal(spawn.mock.callCount(), 0);
    });

    it("does not sweep a PID after the worker reports that the shell exited", async (testContext) => {
      const pty = await launchedPty();
      const spawn = testContext.mock.method(childProcess, "spawn", () => {});
      pty.handleMessage({ type: "exit", payload: { exitCode: 0 } });

      pty.kill();

      assert.equal(spawn.mock.callCount(), 0);
      assert.equal(pty.destroyed, true);
    });

    it("survives a sweep that cannot be spawned", async (testContext) => {
      let pty = await launchedPty();
      testContext.mock.method(childProcess, "spawn", () => {
        throw new Error("ENOENT");
      });

      assert.doesNotThrow(() => pty.kill());
      assert.equal(pty.destroyed, true);
    });

    it("reports an asynchronous helper launch failure after closing the session", async (testContext) => {
      let pty = await launchedPty();
      const helper = new EventEmitter();
      const failure = new Error("ENOENT");
      const spawnResult2 = helper;
      testContext.mock.method(childProcess, "spawn", () => spawnResult2);
      const report = testContext.mock.method(require("../../lib/log"), "error", () => {});

      pty.kill();
      assert.equal(pty.destroyed, true);
      helper.emit("error", failure);
      helper.emit("close", -1, null);

      assert.deepEqual(
        report.mock.calls.map((call) => call.arguments),
        [["Failed to sweep the terminal's descendants:", failure]],
      );
    });
  });
});
