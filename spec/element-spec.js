// const nodePty = require('node-pty');
const { TerminalElement } = require("../lib/element");
const { TerminalModel } = require("../lib/model");
let TerminalPackage = require("../lib/terminal");
const { Terminal } = require("@xterm/xterm");
const { FitAddon } = require("@xterm/addon-fit");
const { Pty, PtyHost } = require("../lib/pty");
const { configSchema } = require("../package.json");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const timers = require("node:timers");

const {
  activatePackage,
  wait,
  registerRendererPtyModule,
  createMockWorkerProcess,
} = require("./helpers");
registerRendererPtyModule(TerminalElement, { Pty, PtyHost });

const path = require("path");
const temp = require("@lumine-code/fs-temp");
temp.track();

let createdElements = [];

describe("TerminalElement", () => {
  let savedPlatform = process.platform;
  let element, tmpdir;

  async function createElement(uri = `terminal://some-session-id/`) {
    let terminals = new Set();
    let model = new TerminalModel({ uri, terminals });
    await model.ready();
    model.pane = jasmine.createSpyObj("pane", ["removeItem", "getActiveItem", "destroyItem"]);

    let terminalElement = TerminalElement.create();
    await terminalElement.initialize(model);
    await terminalElement.createTerminal();
    document.getElementById("jasmine-content").appendChild(terminalElement);
    createdElements.push(terminalElement);
    return terminalElement;
  }

  beforeEach(async () => {
    jasmine.useRealClock();
    TerminalPackage = (await activatePackage()).mainModule;
    await lumine.updateProcessEnvAndTriggerHooks();

    let ptyProcess = jasmine.createSpyObj("ptyProcess", [
      "kill",
      "write",
      "resize",
      "on",
      "removeAllListeners",
    ]);
    ptyProcess.title = "some-test-process";
    // Each spec observes its own host; the shared one otherwise survives from
    // whichever spec booted it first.
    PtyHost.releaseShared();
    spyOn(PtyHost.prototype, "spawn").and.callFake(createMockWorkerProcess);
    spyOn(Pty.prototype, "ready").and.returnValue(Promise.resolve());
    spyOn(Pty.prototype, "kill").and.returnValue(undefined);
    spyOn(lumine.shell, "openExternal");
    spyOn(lumine.shell, "openPath");
    spyOn(lumine.shell, "showItemInFolder");
    element = await createElement();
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
    expect(element.terminal).toBeTruthy();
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
    expect(getComputedStyle(track).visibility).toBe("hidden");
    element.revealScrollbar();
    expect(element.classList.contains("terminal--scrollbar-active")).toBeFalse();

    await writeOutput(element.terminal, "visible output\r\n".repeat(element.terminal.rows * 3));
    await waitForOverflow(true);
    expect(getComputedStyle(track).visibility).toBe("visible");
    element.revealScrollbar();
    expect(element.classList.contains("terminal--scrollbar-active")).toBeTrue();

    element.terminal.clear();
    await waitForOverflow(false);
    expect(getComputedStyle(track).visibility).toBe("hidden");
    expect(element.classList.contains("terminal--scrollbar-active")).toBeFalse();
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

  it("disables the renderer hide timer for real output, programmatic scroll and wheel", async () => {
    const scrollable = rendererScrollbar(element.terminal);
    expect(scrollable._revealOnScroll).toBeFalse();
    const hide = spyOn(scrollable._hideTimeout, "cancelAndSet").and.callThrough();
    const scroll = jasmine.createSpy("real renderer scroll");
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
      expect(scroll).toHaveBeenCalled();
      expect(hide).not.toHaveBeenCalled();
      expect(element.classList.contains("terminal--scrollbar-active")).toBeFalse();
    } finally {
      subscription.dispose();
    }
  });

  it("reports accepted terminal navigation, including a Shift-Page boundary, but not typing", () => {
    const reveal = spyOn(element, "revealScrollbar");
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
    expect(reveal).toHaveBeenCalledTimes(1);
    key("PageUp", 33, true);
    expect(reveal).toHaveBeenCalledTimes(2);
    key("Tab", 9);
    expect(reveal).toHaveBeenCalledTimes(3);
    key("a", 65);
    expect(reveal).toHaveBeenCalledTimes(3);
  });

  it("keeps programmatic scroll and new output quiet but reports a handled same-match find request", async () => {
    await new Promise((resolve) => element.terminal.write("row\r\n".repeat(100), resolve));
    const reveal = spyOn(element, "revealScrollbar");
    const scroll = jasmine.createSpy("native scroll");
    const subscription = element.terminal.onScroll(scroll);
    element.terminal.scrollLines(-1);
    element.terminal.scrollToTop();
    element.terminal.scrollToBottom();
    await new Promise((resolve) => element.terminal.write("new output\r\n".repeat(20), resolve));
    expect(scroll).toHaveBeenCalled();
    expect(reveal).not.toHaveBeenCalled();
    expect(element.classList.contains("terminal--scrollbar-active")).toBeFalse();
    subscription.dispose();
    element.findPalette.term = "row";
    element.findPalette.resultCount = 1;
    spyOn(element.findPalette.searchAddon, "findNext").and.returnValue(true);
    element.findNext();
    expect(reveal).toHaveBeenCalledTimes(1);
  });

  it("does not extend or clear a navigation deadline when wheel or native scrolling follows it", async () => {
    await new Promise((resolve) => element.terminal.write("row\r\n".repeat(100), resolve));
    element.terminal.scrollToTop();
    let now = 0;
    let nextTimer = 0;
    const timers = new Map();
    spyOn(window.performance, "now").and.callFake(() => now);
    spyOn(window, "setTimeout").and.callFake((callback, delay) => {
      const id = ++nextTimer;
      timers.set(id, { at: now + delay, callback });
      return id;
    });
    spyOn(window, "clearTimeout").and.callFake((id) => timers.delete(id));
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
      expect(element.classList.contains("terminal--scrollbar-active")).toBeTrue();
      tick(299);
      expect(element.classList.contains("terminal--scrollbar-active")).toBeTrue();
      tick(1);
      expect(element.classList.contains("terminal--scrollbar-active")).toBeFalse();
      element.terminal.scrollToBottom();
      scrollable.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -120 }),
      );
      tick(100);
      expect(element.classList.contains("terminal--scrollbar-active")).toBeFalse();
    } finally {
      jasmine.useRealClock();
    }
  });

  it("keeps xterm's drag state until release outside the terminal", () => {
    const thumb = element.querySelector(".slider, .xterm-slider");
    const activeClass = thumb.classList.contains("xterm-slider") ? "xterm-active" : "active";
    // Exercise xterm's supported window-listener fallback for uncaptured pointers.
    spyOn(thumb, "setPointerCapture").and.throwError("No active pointer");
    thumb.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        button: 0,
        buttons: 1,
      }),
    );
    expect(thumb.classList.contains(activeClass)).toBeTrue();
    window.dispatchEvent(
      new PointerEvent("pointermove", { pointerId: 1, buttons: 1, clientX: -100, clientY: -100 }),
    );
    expect(thumb.classList.contains(activeClass)).toBeTrue();
    window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, buttons: 0 }));
    expect(thumb.classList.contains(activeClass)).toBeFalse();
    expect(element.classList.contains("terminal--scrollbar-active")).toBeFalse();
  });

  it("retires the shared renderer activity and removes its visible class", async () => {
    await writeOutput(element.terminal, "scrollback\r\n".repeat(80));
    await waitForOverflow(true);
    element.revealScrollbar();
    expect(element.classList.contains("terminal--scrollbar-active")).toBeTrue();
    element.destroy();
    expect(element.classList.contains("terminal--scrollbar-active")).toBeFalse();
    element.revealScrollbar();
    expect(element.classList.contains("terminal--scrollbar-active")).toBeFalse();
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

      expect(element.getShellCommand()).toBe(process.env.COMSPEC);
      expect(lumine.config.get("terminal.terminal.shell")).toBe("");
    });

    it("uses cmd.exe when COMSPEC is absent", () => {
      Object.defineProperty(process, "platform", { value: "win32" });
      delete process.env.COMSPEC;

      expect(element.getShellCommand()).toBe("cmd.exe");
      expect(lumine.config.get("terminal.terminal.shell")).toBe("");
    });

    it("uses the login shell for a blank Unix setting without saving it", () => {
      Object.defineProperty(process, "platform", { value: "linux" });
      process.env.SHELL = "/bin/zsh";

      expect(element.getShellCommand()).toBe("/bin/zsh");
      expect(lumine.config.get("terminal.terminal.shell")).toBe("");
    });

    it("uses /bin/sh when SHELL is absent", () => {
      Object.defineProperty(process, "platform", { value: "linux" });
      delete process.env.SHELL;

      expect(element.getShellCommand()).toBe("/bin/sh");
      expect(lumine.config.get("terminal.terminal.shell")).toBe("");
    });

    it("uses an explicitly configured shell instead of the environment default", () => {
      lumine.config.set("terminal.terminal.shell", "custom-shell");

      expect(element.getShellCommand()).toBe("custom-shell");
    });
  });

  it("keeps the PTY, terminal buffer and selection alive across physical editor windows", async () => {
    const workspace = lumine.workspace;
    jasmine.attachToDOM(workspace.getElement());
    const model = element.getModel();
    await workspace.open(model);
    const terminal = element.terminal;
    const pty = element.pty;
    await new Promise((resolve) => terminal.write("window transfer state\r\n", resolve));
    terminal.select(0, 0, 6);
    const selection = terminal.getSelection();
    const spawnCount = PtyHost.prototype.spawn.calls.count();
    const killed = pty.kill.calls.count();
    const pane = workspace.paneForItem(model);
    let extra;
    try {
      extra = await workspace.detachPane(pane);
      expect(element.ownerDocument).toBe(extra.getDocument());
      expect(element.terminal).toBe(terminal);
      expect(element.pty).toBe(pty);
      expect(terminal._core._coreBrowserService.window).toBe(extra.getDOMWindow());
      expect(terminal._core._document).toBe(extra.getDocument());
      expect(terminal.getSelection()).toBe(selection);
      expect(PtyHost.prototype.spawn.calls.count()).toBe(spawnCount);
      expect(pty.kill.calls.count()).toBe(killed);
      await workspace.attachWindow(extra);
      expect(element.ownerDocument).toBe(document);
      expect(element.terminal).toBe(terminal);
      expect(element.pty).toBe(pty);
      expect(terminal._core._document).toBe(document);
      expect(terminal.getSelection()).toBe(selection);
      expect(pty.kill.calls.count()).toBe(killed);
    } finally {
      await workspace.discardEditorWindows();
    }
  });

  // The worker process behind a running terminal can die on its own — a crash
  // inside `node-pty`, or its own uncaught-exception handler. `onExit` cannot
  // report that: it describes a shell that exited through the worker, which a
  // worker that is gone can no longer do.
  describe("when the worker process dies", () => {
    it("says so and stops claiming to be running", async () => {
      spyOn(lumine.notifications, "addError");
      expect(element.isPtyProcessRunning()).toBeTruthy();

      element.pty.process.emit("exit", 1, null);
      await wait(0);

      expect(lumine.notifications.addError).toHaveBeenCalled();
      let [message, options] = lumine.notifications.addError.calls.mostRecent().args;
      expect(message).toBe("Terminal process stopped unexpectedly");
      expect(options.detail).toContain("exited unexpectedly");
      expect(element.isPtyProcessRunning()).toBeFalsy();
    });

    // A crash loop is invisible if each crash quietly starts another shell, and
    // the scrollback of the session that died is worth keeping on screen.
    it("does not restart the shell by itself", async () => {
      spyOn(element, "restartPtyProcess");

      element.pty.process.emit("exit", 1, null);
      await wait(0);

      expect(element.restartPtyProcess).not.toHaveBeenCalled();
    });
  });

  it("initializes with the correct session ID", () => {
    expect(element.getAttribute("session-id")).toBe("some-session-id");
  });

  describe("destroy()", () => {
    it("does not focus a disposed renderer when readiness settles after retirement", async () => {
      let release;
      spyOn(element, "ready").and.returnValue(new Promise((resolve) => (release = resolve)));
      const focus = spyOn(element.terminal, "focus").and.callThrough();
      const setActive = spyOn(element.getModel(), "setActive").and.callThrough();
      const pending = element.focusTerminal();

      element.destroy();
      release();
      await pending;

      expect(focus).not.toHaveBeenCalled();
      expect(setActive).not.toHaveBeenCalled();
    });

    it("kills the pty", () => {
      element.destroy();
      expect(element.pty.kill).toHaveBeenCalled();
    });

    it("destroys the terminal", () => {
      spyOn(element.terminal, "dispose").and.callThrough();
      element.destroy();
      expect(element.terminal.dispose).toHaveBeenCalled();
    });

    it("disposes subscriptions", () => {
      spyOn(element.subscriptions, "dispose").and.callThrough();
      element.destroy();
      expect(element.subscriptions.dispose).toHaveBeenCalled();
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
      expect(errors).toEqual([]);
    });

    it("retires a pending ligature font refresh with its terminal", async () => {
      lumine.config.set("terminal.xterm.ligatures", true);
      const { LigaturesAddon } = await TerminalElement.loadXtermRuntime();
      const activate = spyOn(LigaturesAddon.prototype, "activate").and.callThrough();
      const view = await createElement();
      const target = activate.calls.mostRecent().args[0];
      const refresh = spyOn(view.terminal, "refresh").and.callThrough();
      target.refresh(0, target.rows - 1);
      expect(refresh).toHaveBeenCalledWith(0, view.terminal.rows - 1);
      view.destroy();
      refresh.calls.reset();
      target.refresh(0, target.rows - 1);
      expect(refresh).not.toHaveBeenCalled();
    });
  });

  describe("pathIsDirectory()", () => {
    it("returns false when path omitted", async () => {
      expect(await element.pathIsDirectory()).toBe(false);
    });

    it("returns false when path is undefined", async () => {
      expect(await element.pathIsDirectory(undefined)).toBe(false);
    });

    it("returns false when path is null", async () => {
      expect(await element.pathIsDirectory(null)).toBe(false);
    });

    it("returns false when path is nonexistent directory", async () => {
      let isDirectory = await element.pathIsDirectory(path.join(tmpdir, "non-existent-dir"));
      expect(isDirectory).toBe(false);
    });

    it("returns true when path is temp directory", async () => {
      let isDirectory = await element.pathIsDirectory(tmpdir);
      expect(isDirectory).toBe(true);
    });
  });

  it("getCwd() returns the correct cwd", async () => {
    element.model.cwd = tmpdir;
    expect(await element.getCwd()).toBe(tmpdir);
  });

  describe("createTerminal()", () => {
    async function createUnstartedElement() {
      let terminals = new Set();
      let model = new TerminalModel({
        uri: `terminal://pending-${Date.now()}-${Math.random()}/`,
        terminals,
      });
      await model.ready();
      model.pane = jasmine.createSpyObj("pane", ["removeItem", "getActiveItem", "destroyItem"]);
      let candidate = TerminalElement.create();
      await candidate.initialize(model);
      createdElements.push(candidate);
      return candidate;
    }

    it("creates a terminal object", () => {
      expect(element.terminal).toBeTruthy();
    });

    it("creates a pty instance", () => {
      expect(element.pty).toBeTruthy();
    });

    // The worker is booted at the top of `#createTerminal` so its startup runs
    // alongside xterm's, and `restartPtyProcess` adopts it rather than booting
    // a second one. Two workers here would mean the head start was thrown away
    // and a ~100MB process leaked with it.
    it("boots exactly one worker for the terminal it creates", () => {
      expect(PtyHost.prototype.spawn.calls.count()).toBe(1);
      expect(element.pty.launched).toBe(true);
    });

    it("coalesces concurrent creation", async () => {
      let resolveEnvironment;
      let environment = new Promise((resolve) => (resolveEnvironment = resolve));
      let candidate = await createUnstartedElement();
      spyOn(candidate, "waitForShellEnvironment").and.returnValue(environment);

      let first = candidate.createTerminal();
      let second = candidate.createTerminal();
      expect(second).toBe(first);

      resolveEnvironment();
      await first;
      expect(candidate.terminal).toBeTruthy();
      expect(candidate.pty.launched).toBe(true);
    });

    it("cleans up a booting worker after rejection and allows retry", async () => {
      let candidate = await createUnstartedElement();
      spyOn(candidate, "waitForShellEnvironment").and.returnValues(
        Promise.reject(new Error("environment failed")),
        Promise.resolve(),
      );
      let killsBefore = Pty.prototype.kill.calls.count();

      await expectAsync(candidate.createTerminal()).toBeRejectedWithError("environment failed");
      expect(Pty.prototype.kill.calls.count()).toBe(killsBefore + 1);

      await candidate.createTerminal();
      expect(candidate.terminal).toBeTruthy();
      expect(candidate.pty.launched).toBe(true);
    });

    it("disposes a partially-created xterm and allows retry after a late rejection", async () => {
      let candidate = await createUnstartedElement();
      let attempts = 0;
      spyOn(candidate, "getEnvForLaunch").and.callFake(async () => {
        if (attempts++ === 0) throw new Error("environment launch failed");
        return candidate.getEnv();
      });

      await expectAsync(candidate.createTerminal()).toBeRejectedWithError(
        "environment launch failed",
      );
      expect(candidate.terminal).toBeUndefined();

      await candidate.createTerminal();
      expect(candidate.terminal).toBeTruthy();
      expect(candidate.pty.launched).toBe(true);
    });

    it("does not create resources after being destroyed while waiting", async () => {
      let resolveEnvironment;
      let environment = new Promise((resolve) => (resolveEnvironment = resolve));
      let candidate = await createUnstartedElement();
      spyOn(candidate, "waitForShellEnvironment").and.returnValue(environment);

      let creating = candidate.createTerminal();
      candidate.destroy();
      resolveEnvironment();
      await creating;

      expect(candidate.terminal).toBeUndefined();
      expect(candidate.pty).toBeUndefined();
    });

    it("loads xterm while shell setup waits and creates nothing after import retirement", async () => {
      const runtime = await TerminalElement.loadXtermRuntime();
      let releaseRuntime;
      const pendingRuntime = new Promise((resolve) => (releaseRuntime = resolve));
      let releaseEnvironment;
      const environment = new Promise((resolve) => (releaseEnvironment = resolve));
      let entered;
      const importing = new Promise((resolve) => (entered = resolve));
      const load = spyOn(TerminalElement, "loadXtermRuntime").and.callFake(() => {
        entered();
        return pendingRuntime;
      });
      const candidate = await createUnstartedElement();
      spyOn(candidate, "waitForShellEnvironment").and.returnValue(environment);
      const kills = Pty.prototype.kill.calls.count();
      const creating = candidate.createTerminal();
      await importing;
      expect(load).toHaveBeenCalledTimes(1);
      expect(candidate.waitForShellEnvironment).toHaveBeenCalledTimes(1);
      candidate.destroy();
      releaseEnvironment();
      releaseRuntime(runtime);
      await creating;
      expect(candidate.terminal).toBeUndefined();
      expect(candidate.pty).toBeUndefined();
      expect(Pty.prototype.kill.calls.count()).toBe(kills + 1);
    });

    it("cleans its booting worker after an import error and retries creation", async () => {
      const runtime = await TerminalElement.loadXtermRuntime();
      const candidate = await createUnstartedElement();
      spyOn(TerminalElement, "loadXtermRuntime").and.returnValues(
        Promise.reject(new Error("xterm import failed")),
        Promise.resolve(runtime),
      );
      const kills = Pty.prototype.kill.calls.count();
      await expectAsync(candidate.createTerminal()).toBeRejectedWithError("xterm import failed");
      expect(candidate.terminal).toBeUndefined();
      expect(Pty.prototype.kill.calls.count()).toBe(kills + 1);
      await candidate.createTerminal();
      expect(candidate.terminal).toBeTruthy();
      expect(candidate.pty.launched).toBe(true);
    });

    it("keeps another terminal's pending runtime usable after one terminal closes", async () => {
      const runtime = await TerminalElement.loadXtermRuntime();
      let release;
      const pending = new Promise((resolve) => (release = resolve));
      let entered;
      const importing = new Promise((resolve) => (entered = resolve));
      let callers = 0;
      spyOn(TerminalElement, "loadXtermRuntime").and.callFake(() => {
        if (++callers === 2) entered();
        return pending;
      });
      const first = await createUnstartedElement();
      const second = await createUnstartedElement();
      const firstCreation = first.createTerminal();
      const secondCreation = second.createTerminal();
      await importing;
      first.destroy();
      release(runtime);
      await Promise.all([firstCreation, secondCreation]);
      expect(first.terminal).toBeUndefined();
      expect(first.pty).toBeUndefined();
      expect(second.terminal).toBeTruthy();
      expect(second.pty.launched).toBe(true);
    });
  });

  describe("getExtraXTermOptions()", () => {
    it("passes along values defined in the package config", () => {
      lumine.config.set("terminal.xterm.additionalOptions", `{ "foo": false }`);
      expect(element.getExtraXTermOptions()).toEqual({ foo: false });
    });

    it("notifies the user when the config field is invalid JSON", () => {
      spyOn(lumine.notifications, "addError").and.callThrough();
      lumine.config.set("terminal.xterm.additionalOptions", `{ "foo": false`);
      expect(element.getExtraXTermOptions()).toEqual({});
      expect(lumine.notifications.addError).toHaveBeenCalled();
    });
  });

  describe("getOverviewRulerOptions()", () => {
    it("sizes the overlay from the editor token without creating a native probe", () => {
      element.style.setProperty("--scrollbar-size-editor", "14px");
      spyOn(element, "appendChild").and.callThrough();
      expect(element.getOverviewRulerOptions().width).toBe(14);
      expect(element.appendChild).not.toHaveBeenCalled();
    });

    it("uses the same supported thickness bounds as the shared scrollbar", () => {
      element.style.setProperty("--scrollbar-size-editor", "80px");
      expect(element.getOverviewRulerOptions().width).toBe(40);
      element.style.setProperty("--scrollbar-size-editor", "1px");
      expect(element.getOverviewRulerOptions().width).toBe(4);
    });
  });

  it("jumps immediately on an xterm track press and cancels pending smooth scrolling", () => {
    const scrollable = element.terminal._core._viewport._scrollableElement;
    const model = scrollable._scrollable;
    scrollable.setScrollDimensions({ height: 200, scrollHeight: 2000 });
    model.setSmoothScrollDuration(1000);
    model.setScrollPositionNow({ scrollTop: 0 });
    model.setScrollPositionSmooth({ scrollTop: 1800 });
    expect(model.hasPendingScrollAnimation()).toBeTrue();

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
    expect(model.getCurrentScrollPosition().scrollTop).toBe(expected);
    expect(expected).toBeGreaterThan(0);
    expect(model.hasPendingScrollAnimation()).toBeFalse();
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
      expect(element.getEnv().COLORTERM).toBe("truecolor");
    });

    it("identifies Lumine and its version", () => {
      let env = element.getEnv();
      expect(env.TERM_PROGRAM).toBe("lumine");
      expect(env.TERM_PROGRAM_VERSION).toBe(lumine.application.getVersion());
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
        for (let key of Object.keys(inherited)) expect(env[key]).toBeUndefined();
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
        for (let key of keys) expect(env[key]).toBeUndefined();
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
        expect(env.TERMINAL_TEST_SAFE).toBe("override");
        expect(env.TERM_PROGRAM).toBe("custom");
        expect(env.TERM_PROGRAM_VERSION).toBe(lumine.application.getVersion());
        expect(env.LUMINE_BRIDGE_PORT).toBe("3100");
        expect(env.COLORTERM).toBeUndefined();
      } finally {
        if (originalSafe === undefined) delete process.env.TERMINAL_TEST_SAFE;
        else process.env.TERMINAL_TEST_SAFE = originalSafe;
      }
    });

    it("deletes process launch variables by default", () => {
      expect(configSchema.terminal.properties.env.properties.deleteEnv.default).toEqual([
        "NODE_ENV",
        "NODE_OPTIONS",
        "WINDOW",
      ]);
    });

    it("lets the delete list remove COLORTERM", () => {
      lumine.config.set("terminal.terminal.env.deleteEnv", ["COLORTERM"]);
      expect(element.getEnv().COLORTERM).toBe(undefined);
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

        expect(env.LUMINE_BRIDGE_HOST).toBeUndefined();
        expect(env.LUMINE_BRIDGE_PORT).toBeUndefined();
        expect(env.LUMINE_BRIDGE_TOKEN).toBeUndefined();
        expect(process.env.LUMINE_BRIDGE_HOST).toBe("127.0.0.1");
        expect(process.env.LUMINE_BRIDGE_PORT).toBe("3000");
        expect(process.env.LUMINE_BRIDGE_TOKEN).toBe("secret");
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
      expect(element.getEnv(3000).LUMINE_BRIDGE_PORT).toBe("4321");

      lumine.config.set("terminal.terminal.env.deleteEnv", ["LUMINE_BRIDGE_PORT"]);
      expect(element.getEnv(3000).LUMINE_BRIDGE_PORT).toBeUndefined();
    });
  });

  describe("getXtermOptions()", () => {
    it("uses a steady cursor", () => {
      expect(element.getXtermOptions().cursorBlink).toBe(false);
    });

    it("keeps text readable against application-defined cell backgrounds", () => {
      expect(element.getXtermOptions().minimumContrastRatio).toBe(4.5);
    });

    it("applies the configured scrollback", () => {
      lumine.config.set("terminal.xterm.scrollback", 4321);
      expect(element.getXtermOptions().scrollback).toBe(4321);
    });

    it("lets additionalOptions override scrollback", () => {
      lumine.config.set("terminal.xterm.additionalOptions", `{ "scrollback": 99 }`);
      expect(element.getXtermOptions().scrollback).toBe(99);
    });

    it("lets additionalOptions override the minimum contrast ratio", () => {
      lumine.config.set("terminal.xterm.additionalOptions", `{ "minimumContrastRatio": 1 }`);
      expect(element.getXtermOptions().minimumContrastRatio).toBe(1);
    });
  });

  describe("showNotification()", () => {
    it("keeps diagnostic paths literal in the banner and below the global heading", () => {
      const detail = String.raw`Command: C:\Programs\[shell]\_launch <unknown>`;
      spyOn(lumine.notifications, "addError");
      element.showNotification("Failed to start terminal", "error", { detail, force: true });
      expect(lumine.notifications.addError).toHaveBeenCalledOnceWith("Failed to start terminal", {
        detail,
      });
      const inlineDetail = element.querySelector(".terminal__notification-detail");
      expect(inlineDetail.textContent).toBe(detail);
      expect(inlineDetail.children.length).toBe(0);
    });
    it("is gated by behavior.showNotifications, except when forced", () => {
      spyOn(lumine.notifications, "addInfo");
      element.showNotification("hello", "info");
      expect(lumine.notifications.addInfo).toHaveBeenCalled();

      lumine.notifications.addInfo.calls.reset();
      lumine.config.set("terminal.behavior.showNotifications", false);
      element.showNotification("hello", "info");
      expect(lumine.notifications.addInfo).not.toHaveBeenCalled();

      element.showNotification("hello", "info", { force: true });
      expect(lumine.notifications.addInfo).toHaveBeenCalled();
    });
  });

  describe("updateTheme()", () => {
    it("does not offer the retired Atom presets", () => {
      const values = configSchema.appearance.properties.theme.enum.map((entry) =>
        typeof entry === "string" ? entry : entry.value,
      );
      expect(values).not.toContain("Atom Dark");
      expect(values).not.toContain("Atom Light");
    });

    it("repaints when the resolved colors change", () => {
      spyOn(element, "flushXtermRender").and.callThrough();
      lumine.config.set("terminal.appearance.theme", "Base16 Tomorrow Dark");
      element.updateTheme();
      expect(element.terminal.options.theme.background).toBe("#1d1f21");

      lumine.config.set("terminal.appearance.theme", "Base16 Tomorrow Light");
      element.updateTheme();
      expect(element.terminal.options.theme.background).toBe("#ffffff");
      expect(element.style.backgroundColor).toBe("rgb(255, 255, 255)");
      expect(element.flushXtermRender).toHaveBeenCalled();
      expect(
        element.terminal._core._renderService._renderDebouncer._animationFrame,
      ).toBeUndefined();
    });

    it("leaves the glyph atlas alone when nothing moved", () => {
      lumine.config.set("terminal.appearance.theme", "Base16 Tomorrow Dark");
      element.updateTheme();

      spyOn(element, "setMainBackgroundColor").and.callThrough();
      element.updateTheme();
      // Reapplying would also reassign `options.theme`, which makes xterm throw
      // away its glyph atlas and repaint the whole viewport.
      expect(element.setMainBackgroundColor).not.toHaveBeenCalled();
    });
  });

  function provideLauncher() {
    const launcher = jasmine.createSpyObj("launcher", ["open", "create"]);
    launcher.open.and.resolveTo({});
    const launcherLease = lumine.packages.serviceHub.provide("launcher", "1.0.0", launcher);
    return { launcher, launcherLease };
  }

  describe("activateLink()", () => {
    const { pathToFileURL, fileURLToPath } = require("url");
    const fs = require("node:fs/promises");
    const WEB_URI = "https://example.com/";
    let launcher, launcherLease, pane;

    beforeEach(() => {
      ({ launcher, launcherLease } = provideLauncher());
      pane = lumine.workspace.getCenter().getActivePane();
      spyOn(lumine.workspace, "open");
    });

    afterEach(() => launcherLease.dispose());

    it("opens nothing and shows no notification on a plain click", async () => {
      spyOn(lumine.notifications, "addInfo");
      await element.activateLink({ ctrlKey: false, metaKey: false }, WEB_URI);
      expect(lumine.notifications.addInfo).not.toHaveBeenCalled();
      expect(lumine.shell.openExternal).not.toHaveBeenCalled();
      expect(lumine.workspace.open).not.toHaveBeenCalled();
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
          expect(await element.activateLink(event, WEB_URI)).toBe(false);
        }
        expect(lumine.shell.openExternal).not.toHaveBeenCalled();
        expect(await element.activateLink({ altKey: true, button: 0 }, WEB_URI)).toBe(true);
        expect(lumine.shell.openExternal).toHaveBeenCalledOnceWith(WEB_URI);
      });
    }

    it("does not declare the obsolete link modifier settings", () => {
      expect(configSchema.behavior.properties.requireModifierToOpenUrls).toBeUndefined();
      expect(configSchema.advanced.properties.warnAboutModifierWhenOpeningUrls).toBeUndefined();
    });

    it("ignores saved settings that previously allowed plain clicks", async () => {
      lumine.config.set("terminal.behavior.requireModifierToOpenUrls", false);
      lumine.config.set("terminal.advanced.warnAboutModifierWhenOpeningUrls", false);
      expect(await element.activateLink({ button: 0 }, WEB_URI)).toBe(false);
      expect(lumine.shell.openExternal).not.toHaveBeenCalled();
      expect(await element.activateLink({ altKey: true, button: 0 }, WEB_URI)).toBe(true);
      expect(lumine.shell.openExternal).toHaveBeenCalledOnceWith(WEB_URI);
    });

    it("opens mailto links through the constrained external shell API", async () => {
      const uri = "mailto:issues@example.com";

      expect(await element.activateLink({ altKey: true, button: 0 }, uri)).toBe(true);
      expect(lumine.shell.openExternal).toHaveBeenCalledWith(uri);
    });

    it("warns and rejects unsupported OSC 8 protocols", async () => {
      spyOn(lumine.notifications, "addWarning");

      expect(await element.activateLink({ altKey: true, button: 0 }, "javascript:alert(1)")).toBe(
        false,
      );
      expect(lumine.shell.openExternal).not.toHaveBeenCalled();
      expect(lumine.notifications.addWarning).toHaveBeenCalledWith(
        "Terminal cannot open this link protocol.",
        { detail: "javascript:", dismissable: true },
      );
    });

    it("warns when the operating system cannot open a web link", async () => {
      const error = new Error("no browser");
      lumine.shell.openExternal.and.returnValue(Promise.reject(error));
      spyOn(lumine.notifications, "addWarning");

      expect(await element.activateLink({ altKey: true, button: 0 }, WEB_URI)).toBe(false);
      expect(lumine.notifications.addWarning).toHaveBeenCalledWith(
        "Terminal could not open the link.",
        { detail: error.message, dismissable: true },
      );
    });

    it("chooses an opener for a file link", async () => {
      let filePath = path.join(tmpdir, "linked.txt");
      await fs.writeFile(filePath, "hello");
      let uri = pathToFileURL(filePath).href;
      expect(await element.activateLink({ altKey: true, button: 0 }, uri)).toBe(true);
      expect(launcher.open).toHaveBeenCalledOnceWith({
        path: fileURLToPath(uri),
        pane,
      });
      expect(lumine.workspace.open).not.toHaveBeenCalled();
      expect(lumine.shell.openExternal).not.toHaveBeenCalled();
    });

    it("chooses an opener for a directory link", async () => {
      let uri = pathToFileURL(tmpdir).href;
      await element.activateLink({ altKey: true, button: 0 }, uri);
      expect(launcher.open).toHaveBeenCalledOnceWith({
        path: tmpdir,
        pane,
      });
      expect(lumine.shell.openPath).not.toHaveBeenCalled();
      expect(lumine.workspace.open).not.toHaveBeenCalled();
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
      expect(launcher.open).toHaveBeenCalledOnceWith({
        path: link,
        pane,
      });
      expect(lumine.shell.openPath).not.toHaveBeenCalled();
      expect(lumine.workspace.open).not.toHaveBeenCalled();
    });

    it("opens file links externally with Ctrl and Alt", async () => {
      const filePath = path.join(tmpdir, "linked.txt");
      await fs.writeFile(filePath, "hello");
      const uri = pathToFileURL(filePath).href;

      expect(await element.activateLink({ ctrlKey: true, altKey: true, button: 0 }, uri)).toBe(
        true,
      );

      expect(lumine.shell.openPath).toHaveBeenCalledOnceWith(fileURLToPath(uri));
      expect(launcher.open).not.toHaveBeenCalled();
      expect(lumine.workspace.open).not.toHaveBeenCalled();
    });

    it("keeps Ctrl and Alt web links in the system browser", async () => {
      expect(await element.activateLink({ ctrlKey: true, altKey: true, button: 0 }, WEB_URI)).toBe(
        true,
      );

      expect(lumine.shell.openExternal).toHaveBeenCalledOnceWith(WEB_URI);
      expect(launcher.open).not.toHaveBeenCalled();
      expect(lumine.shell.openPath).not.toHaveBeenCalled();
    });

    it("keeps Alt-Shift web links in the browser without revealing a filesystem path", async () => {
      expect(await element.activateLink({ altKey: true, shiftKey: true, button: 0 }, WEB_URI)).toBe(
        true,
      );

      expect(lumine.shell.openExternal).toHaveBeenCalledOnceWith(WEB_URI);
      expect(lumine.shell.showItemInFolder).not.toHaveBeenCalled();
      expect(launcher.open).not.toHaveBeenCalled();
      expect(lumine.workspace.open).not.toHaveBeenCalled();
    });

    it("keeps Shift and Ctrl-Shift web links inactive", async () => {
      for (const event of [
        { shiftKey: true, button: 0 },
        { ctrlKey: true, shiftKey: true, button: 0 },
      ]) {
        expect(await element.activateLink(event, WEB_URI)).toBe(false);
      }
      expect(lumine.shell.openExternal).not.toHaveBeenCalled();
      expect(launcher.open).not.toHaveBeenCalled();
      expect(lumine.workspace.open).not.toHaveBeenCalled();
    });

    it("reveals an OSC 8 directory link with Alt and Shift", async () => {
      const uri = pathToFileURL(tmpdir).href;

      expect(await element.activateLink({ altKey: true, shiftKey: true, button: 0 }, uri)).toBe(
        true,
      );

      expect(lumine.shell.showItemInFolder).toHaveBeenCalledOnceWith(tmpdir);
      expect(launcher.open).not.toHaveBeenCalled();
      expect(lumine.workspace.open).not.toHaveBeenCalled();
    });

    it("ignores a file link whose path does not exist", async () => {
      let uri = pathToFileURL(path.join(tmpdir, "no-such-file.txt")).href;
      await element.activateLink({ altKey: true, button: 0 }, uri);
      expect(lumine.shell.openExternal).not.toHaveBeenCalled();
      expect(lumine.workspace.open).not.toHaveBeenCalled();
      expect(launcher.open).not.toHaveBeenCalled();
    });

    it("ignores a malformed file link", async () => {
      // An encoded separator is the portable case: `fileURLToPath` rejects it
      // on every platform. The other candidates are not portable — a hosted
      // URI (`file://host/…`) is a valid UNC path on Windows, and a pathless
      // one normalizes to the root directory everywhere but Windows, where
      // there is no drive letter to resolve it against.
      await element.activateLink({ altKey: true, button: 0 }, "file:///a%2Fb");
      expect(lumine.shell.openExternal).not.toHaveBeenCalled();
      expect(lumine.workspace.open).not.toHaveBeenCalled();
      expect(launcher.open).not.toHaveBeenCalled();
    });

    it("is wired up as the terminal's OSC 8 link handler", async () => {
      let handler = element.terminal.options.linkHandler;
      expect(handler.allowNonHttpProtocols).toBe(true);
      spyOn(element, "activateLink");
      let event = { altKey: true, button: 0 };
      handler.activate(event, WEB_URI, {});
      expect(element.activateLink).toHaveBeenCalledWith(event, WEB_URI);
    });
  });

  describe("activateLocalPathLink()", () => {
    let launcher, launcherLease, pane;

    beforeEach(() => {
      ({ launcher, launcherLease } = provideLauncher());
      pane = lumine.workspace.getCenter().getActivePane();
      spyOn(lumine.workspace, "open");
    });

    afterEach(() => launcherLease.dispose());

    it("passes one-based compiler locations to the chooser as zero-based positions", async () => {
      let filePath = path.join(tmpdir, "diagnostic.js");
      await element.activateLocalPathLink({ altKey: true, button: 0 }, filePath, 12, 4);
      expect(launcher.open).toHaveBeenCalledOnceWith({
        path: filePath,
        pane,
        initialLine: 11,
        initialColumn: 3,
      });
      expect(lumine.workspace.open).not.toHaveBeenCalled();
      expect(lumine.shell.openPath).not.toHaveBeenCalled();
    });

    it("uses the first column when the compiler supplies only a line", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      await element.activateLocalPathLink({ altKey: true, button: 0 }, filePath, 12);

      expect(launcher.open).toHaveBeenCalledOnceWith({
        path: filePath,
        pane,
        initialLine: 11,
        initialColumn: 0,
      });
    });

    it("opens files externally with Ctrl and Alt without interpreting their locations", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      await element.activateLocalPathLink(
        { ctrlKey: true, altKey: true, button: 0 },
        filePath,
        12,
        4,
      );

      expect(lumine.shell.openPath).toHaveBeenCalledOnceWith(filePath);
      expect(launcher.open).not.toHaveBeenCalled();
      expect(lumine.shell.showItemInFolder).not.toHaveBeenCalled();
      expect(lumine.workspace.open).not.toHaveBeenCalled();
    });

    it("does not fall back to another action when the chooser is unavailable", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      launcherLease.dispose();
      const dispatch = spyOn(lumine.commands, "dispatch").and.callThrough();

      expect(await element.activateLocalPathLink({ altKey: true, button: 0 }, filePath)).toBe(
        false,
      );
      expect(dispatch).not.toHaveBeenCalled();
      expect(lumine.workspace.open).not.toHaveBeenCalled();
      expect(lumine.shell.openPath).not.toHaveBeenCalled();
    });

    it("keeps a dismissed Launcher request handled without opening the path", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      launcher.open.and.resolveTo(undefined);

      expect(await element.activateLocalPathLink({ altKey: true, button: 0 }, filePath)).toBe(true);

      expect(launcher.open).toHaveBeenCalledOnceWith({ path: filePath, pane });
      expect(lumine.workspace.open).not.toHaveBeenCalled();
      expect(lumine.shell.openPath).not.toHaveBeenCalled();
    });

    it("reveals local paths with Alt and Shift without invoking an opener", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      const event = { altKey: true, shiftKey: true, button: 0 };

      await element.activateLocalPathLink(event, filePath, 12, 4);
      await element.activateLocalPathLink(event, tmpdir);

      expect(lumine.shell.showItemInFolder.calls.allArgs()).toEqual([[filePath], [tmpdir]]);
      expect(lumine.workspace.open).not.toHaveBeenCalled();
      expect(launcher.open).not.toHaveBeenCalled();
      expect(lumine.shell.openPath).not.toHaveBeenCalled();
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
        expect(await element.activateLocalPathLink(event, filePath)).toBe(false);
      }
      expect(lumine.workspace.open).not.toHaveBeenCalled();
      expect(lumine.shell.showItemInFolder).not.toHaveBeenCalled();
      expect(launcher.open).not.toHaveBeenCalled();
    });
  });

  describe("links with the open-external service", () => {
    let service, serviceDisposable, launcher, launcherLease, pane;

    beforeEach(() => {
      ({ launcher, launcherLease } = provideLauncher());
      pane = lumine.workspace.getCenter().getActivePane();
      service = jasmine.createSpyObj("open-external", ["openExternal", "showInFolder"]);
      service.openExternal.and.returnValue(Promise.resolve(""));
      service.showInFolder.and.returnValue(Promise.resolve(""));
      serviceDisposable = TerminalPackage.consumeOpenExternal(service);
      spyOn(lumine.workspace, "open");
    });

    afterEach(() => {
      serviceDisposable.dispose();
      launcherLease.dispose();
    });

    it("opens detected directories through registered external handlers", async () => {
      expect(
        await element.activateLocalPathLink({ ctrlKey: true, altKey: true, button: 0 }, tmpdir),
      ).toBe(true);
      expect(service.openExternal).toHaveBeenCalledOnceWith(tmpdir);
      expect(lumine.shell.openPath).not.toHaveBeenCalled();
      expect(lumine.workspace.open).not.toHaveBeenCalled();
    });

    it("routes OSC 8 directory links through the same external handlers", async () => {
      const { pathToFileURL } = require("url");

      await element.activateLink(
        { ctrlKey: true, altKey: true, button: 0 },
        pathToFileURL(tmpdir).href,
      );

      expect(service.openExternal).toHaveBeenCalledOnceWith(tmpdir);
      expect(lumine.shell.openPath).not.toHaveBeenCalled();
    });

    it("opens detected files through the external handlers with Ctrl and Alt", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");

      await element.activateLocalPathLink(
        { ctrlKey: true, altKey: true, button: 0 },
        filePath,
        12,
        4,
      );

      expect(service.openExternal).toHaveBeenCalledOnceWith(filePath);
      expect(service.showInFolder).not.toHaveBeenCalled();
      expect(lumine.shell.showItemInFolder).not.toHaveBeenCalled();
      expect(lumine.workspace.open).not.toHaveBeenCalled();
      expect(launcher.open).not.toHaveBeenCalled();
    });

    it("uses the system fallback after the service is withdrawn", async () => {
      serviceDisposable.dispose();
      const filePath = path.join(tmpdir, "diagnostic.js");

      const event = { ctrlKey: true, altKey: true, button: 0 };
      await element.activateLocalPathLink(event, tmpdir);
      await element.activateLocalPathLink(event, filePath);

      expect(lumine.shell.openPath.calls.allArgs()).toEqual([[tmpdir], [filePath]]);
      expect(lumine.shell.showItemInFolder).not.toHaveBeenCalled();
      expect(service.openExternal).not.toHaveBeenCalled();
      expect(service.showInFolder).not.toHaveBeenCalled();
    });

    it("reveals files through the current external service with Alt and Shift", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");

      await element.activateLocalPathLink({ altKey: true, shiftKey: true, button: 0 }, filePath);

      expect(service.showInFolder).toHaveBeenCalledOnceWith(filePath);
      expect(service.openExternal).not.toHaveBeenCalled();
      expect(lumine.shell.showItemInFolder).not.toHaveBeenCalled();
      expect(launcher.open).not.toHaveBeenCalled();
      expect(lumine.workspace.open).not.toHaveBeenCalled();
    });

    it("keeps editor navigation and web links independent of external path handlers", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      const webUri = "https://example.com/";

      await element.activateLocalPathLink({ altKey: true, button: 0 }, filePath, 12, 4);
      await element.activateLink({ altKey: true, button: 0 }, webUri);

      expect(launcher.open).toHaveBeenCalledOnceWith({
        path: filePath,
        pane,
        initialLine: 11,
        initialColumn: 3,
      });
      expect(lumine.shell.openExternal).toHaveBeenCalledOnceWith(webUri);
      expect(service.openExternal).not.toHaveBeenCalled();
      expect(service.showInFolder).not.toHaveBeenCalled();
    });

    it("requires Ctrl, Alt and the primary button before calling external handlers", async () => {
      for (const event of [
        { button: 0 },
        { ctrlKey: true, button: 0 },
        { ctrlKey: true, altKey: true, button: 2 },
      ]) {
        expect(await element.activateLocalPathLink(event, tmpdir)).toBe(false);
      }

      expect(await element.activateLocalPathLink({ altKey: true, button: 0 }, tmpdir)).toBe(true);

      expect(service.openExternal).not.toHaveBeenCalled();
      expect(service.showInFolder).not.toHaveBeenCalled();
      expect(launcher.open).toHaveBeenCalledOnceWith({
        path: tmpdir,
        pane,
      });
    });
  });

  describe("clipboard keyboard conventions", () => {
    it("leaves the platform copy keystroke for Lumine instead of writing a control character", () => {
      let onKey = jasmine.createSpy("onKey");
      element.terminal.onKey(onKey);
      spyOn(lumine.clipboard, "write");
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

      expect(onKey).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(true);
      expect(lumine.clipboard.write).toHaveBeenCalled();
    });
  });

  describe("workspace picker keyboard conventions", () => {
    let leases;

    beforeEach(() => {
      leases = [];
      jasmine.attachToDOM(lumine.workspace.getElement());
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
      it(`routes ${command} from the actual xterm textarea without sending it to the shell`, () => {
        const handler = jasmine.createSpy(command);
        const input = jasmine.createSpy("shell input");
        leases.push(
          lumine.commands.add("lumine-workspace", { [command]: handler }),
          lumine.keymaps.add("terminal-picker-spec", {
            "lumine-workspace": { [shortcut]: command },
          }),
          element.terminal.onData(input),
        );

        key({ ...event, platformModifier: true });

        expect(handler).toHaveBeenCalledTimes(1);
        expect(input).not.toHaveBeenCalled();
      });
    }

    it("keeps configured terminal commands ahead of shell control characters", () => {
      const handler = jasmine.createSpy("terminal command");
      const input = jasmine.createSpy("shell input");
      leases.push(
        lumine.commands.add("terminal-view", { "terminal:spec": handler }),
        lumine.keymaps.add("terminal-priority-spec", {
          "terminal-view": { "ctrl-e": "terminal:spec" },
        }),
        element.terminal.onData(input),
      );

      key({ key: "e", code: "KeyE", keyCode: 69 });

      expect(handler).toHaveBeenCalledTimes(1);
      expect(input).not.toHaveBeenCalled();
    });

    it("keeps ordinary Ctrl+C available to the shell", () => {
      const input = jasmine.createSpy("shell input");
      leases.push(element.terminal.onData(input));

      key({ key: "c", code: "KeyC", keyCode: 67 });

      expect(input).toHaveBeenCalledWith("\u0003");
    });
  });

  describe("createTerminal() addon", () => {
    const { WebLinksAddon } = require("@xterm/addon-web-links");
    const { WebglAddon } = require("@xterm/addon-webgl");
    const { ImageAddon } = require("@xterm/addon-image");
    const { ShellIntegrationAddon } = require("../lib/shell-integration");
    const { LocalPathLinkProvider } = require("../lib/link-detection/provider");

    beforeEach(() => {
      spyOn(Terminal.prototype, "loadAddon").and.callThrough();
      spyOn(Terminal.prototype, "registerLinkProvider").and.callThrough();
    });

    afterEach(() => {
      Terminal.prototype.loadAddon.calls.reset();
      Terminal.prototype.registerLinkProvider.calls.reset();
    });

    describe("shell integration", () => {
      it("loads the OSC 633 addon when enabled", async () => {
        lumine.config.set("terminal.shellIntegration.enabled", true);
        await createElement();
        expect(
          Terminal.prototype.loadAddon.calls
            .all()
            .some((call) => call.args[0] instanceof ShellIntegrationAddon),
        ).toBe(true);
      });

      it("keeps the parser available when disabled so a restart can enable injection", async () => {
        lumine.config.set("terminal.shellIntegration.enabled", false);
        await createElement();
        expect(
          Terminal.prototype.loadAddon.calls
            .all()
            .some((call) => call.args[0] instanceof ShellIntegrationAddon),
        ).toBe(true);
      });

      it("launches a supported shell with injected arguments and a nonce", async () => {
        const shell = path.join(tmpdir, process.platform === "win32" ? "bash.exe" : "bash");
        lumine.config.set("terminal.terminal.shell", shell);
        lumine.config.set("terminal.terminal.args", []);
        lumine.config.set("terminal.shellIntegration.enabled", true);
        const terminalElement = await createElement();
        expect(terminalElement.pty.options.file).toBe(shell);
        expect(terminalElement.pty.options.args[0]).toBe("--init-file");
        expect(terminalElement.pty.options.options.env.LUMINE_TERMINAL_INJECTION).toBe("1");
        expect(terminalElement.pty.options.options.env.LUMINE_TERMINAL_NONCE).toMatch(
          /^[0-9a-f-]{36}$/i,
        );
      });

      it("preserves custom arguments by declining injection", async () => {
        const shell = path.join(tmpdir, process.platform === "win32" ? "bash.exe" : "bash");
        const args = ["-c", "echo hi"];
        lumine.config.set("terminal.terminal.shell", shell);
        lumine.config.set("terminal.terminal.args", args);
        const terminalElement = await createElement();
        expect(terminalElement.pty.options.args).toEqual(args);
        expect(terminalElement.pty.options.options.env.LUMINE_TERMINAL_NONCE).toBeUndefined();
      });
    });

    describe("local path detection", () => {
      it("registers the provider when enabled", async () => {
        lumine.config.set("terminal.xterm.localPathDetection", true);
        await createElement();
        expect(
          Terminal.prototype.registerLinkProvider.calls
            .all()
            .some((call) => call.args[0] instanceof LocalPathLinkProvider),
        ).toBe(true);
      });

      it("does not register the provider when disabled", async () => {
        lumine.config.set("terminal.xterm.localPathDetection", false);
        await createElement();
        expect(
          Terminal.prototype.registerLinkProvider.calls
            .all()
            .some((call) => call.args[0] instanceof LocalPathLinkProvider),
        ).toBe(false);
      });
    });

    describe("web-links", () => {
      it("is enabled if configured as such", async () => {
        lumine.config.set("terminal.xterm.webLinks", true);
        await createElement();
        let wasAdded = Terminal.prototype.loadAddon.calls.all().some((call) => {
          return call.args[0] instanceof WebLinksAddon;
        });
        expect(wasAdded).toBe(true);
      });

      it("is disabled if configured as such", async () => {
        lumine.config.set("terminal.xterm.webLinks", false);
        await createElement();
        let wasAdded = Terminal.prototype.loadAddon.calls.all().some((call) => {
          return call.args[0] instanceof WebLinksAddon;
        });
        expect(wasAdded).toBe(false);
      });
    });

    describe("webgl", () => {
      function stubWebglContext() {
        let loseContext = jasmine.createSpy("loseContext");
        let context = {
          getExtension: jasmine
            .createSpy("getExtension")
            .and.callFake((name) => (name === "WEBGL_lose_context" ? { loseContext } : null)),
        };
        spyOn(WebglAddon.prototype, "activate").and.callFake(function () {
          this._renderer = { _gl: context, _charAtlas: undefined };
        });
        return { context, loseContext };
      }

      function loadedWebglAddon() {
        return Terminal.prototype.loadAddon.calls
          .all()
          .find((call) => call.args[0] instanceof WebglAddon)?.args[0];
      }

      it("is enabled if configured as such", async () => {
        lumine.config.set("terminal.xterm.webgl", true);
        await createElement();
        let wasAdded = Terminal.prototype.loadAddon.calls.all().some((call) => {
          return call.args[0] instanceof WebglAddon;
        });
        expect(wasAdded).toBe(true);
      });

      it("is disabled if configured as such", async () => {
        lumine.config.set("terminal.xterm.webgl", false);
        await createElement();
        let wasAdded = Terminal.prototype.loadAddon.calls.all().some((call) => {
          return call.args[0] instanceof WebglAddon;
        });
        expect(wasAdded).toBe(false);
      });

      it("renders output in the DOM and forwards input when no WebGL2 context is available", async () => {
        const getContext = HTMLCanvasElement.prototype.getContext;
        const contexts = spyOn(HTMLCanvasElement.prototype, "getContext").and.callFake(
          function (type, options) {
            return type === "webgl2" ? null : getContext.call(this, type, options);
          },
        );
        const view = await createElement();
        expect(contexts.calls.allArgs().some(([type]) => type === "webgl2")).toBeTrue();
        const rows = view.querySelector(".xterm-rows");
        expect(rows).toBeTruthy();
        await writeOutput(view.terminal, "DOM ready");
        await window.waitForFrames(() => rows.textContent.includes("DOM ready"));
        const input = spyOn(view.pty, "write");
        view.terminal.input("ping", true);
        expect(input).toHaveBeenCalledWith("ping");
      });

      it("releases a partially initialized context and reports the setup error once", async () => {
        const loseContext = jasmine.createSpy("loseContext");
        const error = new Error("Cannot subscribe to context loss");
        spyOn(WebglAddon.prototype, "activate").and.callFake(function () {
          this._renderer = {
            _gl: { getExtension: () => ({ loseContext }) },
            _charAtlas: undefined,
          };
          this.onContextLoss = () => {
            throw error;
          };
        });
        const warn = spyOn(console, "warn");
        const view = await createElement();
        expect(warn).toHaveBeenCalledWith(
          "Terminal could not initialize its WebGL renderer:",
          error,
        );
        expect(view.querySelector(".xterm-rows")).toBeTruthy();
        expect(loseContext).toHaveBeenCalledTimes(1);
        view.destroy();
        expect(loseContext).toHaveBeenCalledTimes(1);
      });

      it("releases the WebGL context after terminal disposal", async () => {
        let { loseContext } = stubWebglContext();
        let terminalElement = await createElement();
        let order = [];
        let dispose = terminalElement.terminal.dispose;
        spyOn(terminalElement.terminal, "dispose").and.callFake(function () {
          order.push("dispose");
          return dispose.call(this);
        });
        loseContext.and.callFake(() => order.push("lose-context"));

        terminalElement.destroy();

        expect(loseContext).toHaveBeenCalledTimes(1);
        expect(order).toEqual(["dispose", "lose-context"]);
      });

      it("does not lose an already-lost context again", async () => {
        let { context } = stubWebglContext();
        await createElement();
        let addon = loadedWebglAddon();

        addon._onContextLoss.fire();

        expect(context.getExtension).not.toHaveBeenCalled();
      });

      it("tolerates a missing private renderer or context-loss extension", async () => {
        let renderers = [undefined, { _gl: { getExtension: () => null }, _charAtlas: undefined }];
        spyOn(WebglAddon.prototype, "activate").and.callFake(function () {
          this._renderer = renderers.shift();
        });
        let withoutRenderer = await createElement();
        expect(() => withoutRenderer.destroy()).not.toThrow();

        let withoutExtension = await createElement();
        expect(() => withoutExtension.destroy()).not.toThrow();
      });
    });

    describe("images", () => {
      function loadedImageAddon() {
        let call = Terminal.prototype.loadAddon.calls
          .all()
          .find((call) => call.args[0] instanceof ImageAddon);
        return call?.args[0];
      }

      it("is enabled if configured as such", async () => {
        lumine.config.set("terminal.xterm.images", true);
        await createElement();
        expect(loadedImageAddon()).not.toBeUndefined();
      });

      it("is disabled if configured as such", async () => {
        lumine.config.set("terminal.xterm.images", false);
        await createElement();
        expect(loadedImageAddon()).toBeUndefined();
      });

      it("takes its storage limit from the config", async () => {
        lumine.config.set("terminal.xterm.images", true);
        lumine.config.set("terminal.xterm.imageStorageLimit", 42);
        await createElement();
        expect(loadedImageAddon().storageLimit).toBe(42);
      });

      it("follows the storage limit as it changes", async () => {
        lumine.config.set("terminal.xterm.images", true);
        lumine.config.set("terminal.xterm.imageStorageLimit", 42);
        await createElement();
        lumine.config.set("terminal.xterm.imageStorageLimit", 8);
        expect(loadedImageAddon().storageLimit).toBe(8);
      });
    });
  });

  describe("restartPtyProcess()", () => {
    it("retires the old route once before awaiting the replacement directory", async () => {
      const previous = element.pty;
      const directory = Promise.withResolvers();
      spyOn(element, "getCwd").and.returnValue(directory.promise);
      const exited = spyOn(element.model, "exit");
      const data = spyOn(element.model, "handleNewData");
      const notified = spyOn(element, "showNotification");
      const restarting = element.restartPtyProcess();
      // kill is stubbed here, so already queued callbacks still reach their listeners.
      previous.emitter.emit("data", "stale");
      previous.emitter.emit("exit", 0);
      previous.emitter.emit("error", new Error("retired"));
      directory.resolve(tmpdir);
      await restarting;
      expect(exited).not.toHaveBeenCalled();
      expect(data).not.toHaveBeenCalled();
      expect(notified).not.toHaveBeenCalled();
      expect(previous.kill).toHaveBeenCalledTimes(1);
      expect(element.pty).not.toBe(previous);
    });

    it("creates a new pty instance", async () => {
      let oldPty = element.pty;
      await element.restartPtyProcess();
      expect(element.pty).not.toBe(oldPty);
    });

    it('sets the "running" flag to true', async () => {
      expect(element.isPtyProcessRunning()).toBe(true);
      let promise = element.restartPtyProcess();
      expect(element.isPtyProcessRunning()).toBe(false);
      await promise;
      expect(element.isPtyProcessRunning()).toBe(true);
    });

    it("coalesces concurrent restarts", async () => {
      let resolveCwd;
      let cwd = new Promise((resolve) => (resolveCwd = resolve));
      spyOn(element, "getCwd").and.returnValue(cwd);

      let first = element.restartPtyProcess();
      let second = element.restartPtyProcess();
      expect(second).toBe(first);

      resolveCwd(tmpdir);
      await first;
      expect(element.isPtyProcessRunning()).toBe(true);
    });

    it("allows retry after a rejected restart", async () => {
      spyOn(element, "getCwd").and.returnValues(
        Promise.reject(new Error("cwd failed")),
        Promise.resolve(tmpdir),
      );

      await expectAsync(element.restartPtyProcess()).toBeRejectedWithError("cwd failed");
      await element.restartPtyProcess();
      expect(element.isPtyProcessRunning()).toBe(true);
    });

    it("does not launch another worker after destruction during an await", async () => {
      let resolveCwd;
      let cwd = new Promise((resolve) => (resolveCwd = resolve));
      spyOn(element, "getCwd").and.returnValue(cwd);
      spyOn(Pty.prototype, "launch").and.callThrough();

      let restarting = element.restartPtyProcess();
      element.destroy();
      resolveCwd(tmpdir);
      await restarting;

      expect(Pty.prototype.launch).not.toHaveBeenCalled();
      expect(element.isPtyProcessRunning()).toBe(false);
    });

    // Left unset, node-pty spawns the shell at 80x30. The shell then writes its
    // first output at a width the terminal does not have, and the refit that
    // follows makes conpty reflow what it just printed — visible as the text
    // flickering the moment it arrives.
    it("spawns the shell at the terminal's fitted container size", async () => {
      const geometry = { cols: 123, rows: 45 };
      spyOn(FitAddon.prototype, "proposeDimensions").and.returnValue(geometry);
      let launched;
      spyOn(Pty.prototype, "launch").and.callFake(function (options) {
        launched = options;
        this.launched = true;
        return Promise.resolve();
      });

      await element.restartPtyProcess();

      expect(launched.options.cols).toBe(geometry.cols);
      expect(launched.options.rows).toBe(geometry.rows);
    });

    it("uses the bundled ConPTY on Windows", async () => {
      Object.defineProperty(process, "platform", { value: "win32" });
      let launched;
      spyOn(Pty.prototype, "launch").and.callFake(function (options) {
        launched = options;
        this.launched = true;
        return Promise.resolve();
      });

      await element.restartPtyProcess();

      expect(launched.options.useConptyDll).toBe(true);
    });

    it("reads the current MCP port for every new and restarted shell", async () => {
      let ports = [3100, 3101];
      let service = {
        getBridgePortWhenReady: jasmine
          .createSpy("getBridgePortWhenReady")
          .and.callFake(async () => ports.shift()),
      };
      let serviceDisposable = TerminalPackage.consumeMcpBridge(service);
      let launches = [];
      spyOn(Pty.prototype, "launch").and.callFake(function (options) {
        launches.push(options);
        this.launched = true;
        return Promise.resolve();
      });

      try {
        let mcpElement = await createElement(`terminal://mcp-session/`);
        await mcpElement.restartPtyProcess();
      } finally {
        serviceDisposable.dispose();
      }

      expect(service.getBridgePortWhenReady).toHaveBeenCalledTimes(2);
      expect(launches[0].options.env.LUMINE_BRIDGE_PORT).toBe("3100");
      expect(launches[1].options.env.LUMINE_BRIDGE_PORT).toBe("3101");
      for (let launch of launches) {
        expect(launch.options.env.LUMINE_BRIDGE_HOST).toBeUndefined();
        expect(launch.options.env.LUMINE_BRIDGE_TOKEN).toBeUndefined();
      }
    });

    it("still launches when the optional MCP bridge cannot provide a port", async () => {
      let service = {
        getBridgePortWhenReady: jasmine
          .createSpy("getBridgePortWhenReady")
          .and.rejectWith(new Error("bridge unavailable")),
      };
      let serviceDisposable = TerminalPackage.consumeMcpBridge(service);
      let launched;
      spyOn(Pty.prototype, "launch").and.callFake(function (options) {
        launched = options;
        this.launched = true;
        return Promise.resolve();
      });

      try {
        await element.restartPtyProcess();
      } finally {
        serviceDisposable.dispose();
      }

      expect(launched.options.env.LUMINE_BRIDGE_PORT).toBeUndefined();
      expect(element.isPtyProcessRunning()).toBe(true);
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
    it("does not forward an unmeasurable geometry to the PTY", () => {
      let resize = spyOn(element.pty, "resize");
      spyOn(FitAddon.prototype, "proposeDimensions").and.returnValue({ cols: NaN, rows: NaN });
      element.resizePtyToTerminal();
      expect(resize).not.toHaveBeenCalled();
    });

    it("forwards a changed geometry", () => {
      let resize = spyOn(element.pty, "resize");
      spyOn(FitAddon.prototype, "proposeDimensions").and.returnValue({ cols: 123, rows: 45 });
      element.resizePtyToTerminal();
      expect(resize).toHaveBeenCalledWith(123, 45);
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
    async function triggerPtyResize() {
      let resize = spyOn(element.pty, "resize");
      element.terminal.options.fontSize += 6;
      for (let i = 0; i < 40 && !resize.calls.count(); i++) {
        element.refitTerminal();
        if (!resize.calls.count()) await wait(25);
      }
      expect(resize).toHaveBeenCalled();
    }

    it("writes output straight through when no resize is pending", async () => {
      // Element creation leaves a debounced PTY resize — and so possibly a
      // repaint hold — pending; let both settle before asserting on the
      // direct path.
      await wait(800);
      let write = spyOn(element.terminal, "write");
      element.pty.emitter.emit("data", "plain output");
      expect(write).toHaveBeenCalledWith("plain output");
    });

    it("batches the output that follows a resize into one synchronized write", async () => {
      await triggerPtyResize();
      let write = spyOn(element.terminal, "write");

      // The repaint arrives as separate messages: erase first, content later.
      element.pty.emitter.emit("data", "\x1b[2J");
      element.pty.emitter.emit("data", "repainted screen");
      expect(write).not.toHaveBeenCalled();

      // The batch closes on the first quiet gap in the stream.
      for (let i = 0; i < 40 && !write.calls.count(); i++) await wait(25);
      expect(write).toHaveBeenCalledTimes(1);
      expect(write.calls.argsFor(0)[0]).toBe("\x1b[?2026h\x1b[2Jrepainted screen\x1b[?2026l");
    });
  });
});

describe("Pty", () => {
  let workerProcesses;

  function spawnMessages(workerProcess) {
    return workerProcess.stdin.write.calls
      .allArgs()
      .map(([raw]) => JSON.parse(raw))
      .filter((message) => message.type === "spawn");
  }

  beforeEach(() => {
    jasmine.useRealClock();
    workerProcesses = [];
    PtyHost.releaseShared();
    spyOn(PtyHost.prototype, "spawn").and.callFake(() => {
      let workerProcess = createMockWorkerProcess();
      workerProcesses.push(workerProcess);
      return workerProcess;
    });
    spyOn(Pty.prototype, "ready").and.returnValue(Promise.resolve());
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
    expect(PtyHost.prototype.spawn).toHaveBeenCalled();
    expect(pty.launched).toBe(false);
    expect(spawnMessages(workerProcesses[0]).length).toBe(0);
  });

  it("asks for the shell when ::launch is called", async () => {
    let pty = new Pty();
    await pty.launch({ file: "sh", args: [], options: {} });
    expect(pty.launched).toBe(true);
    let [spawned] = spawnMessages(workerProcesses[0]);
    expect(spawned.payload.file).toBe("sh");
    // Every message carries the session it belongs to, which is what lets one
    // worker serve several terminals.
    expect(spawned.id).toBe(pty.id);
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

    expect(spawnMessages(workerProcesses[0]).length).toBe(1);
  });

  describe("host sharing", () => {
    it("settles a session closed before boot without cancelling a sibling", async () => {
      const first = new Pty();
      const second = new Pty();
      const booted = first.booted();
      first.kill();
      await expectAsync(booted).toBeRejectedWithError(/closed before readiness/);
      await second.booted();
      expect(second.host.destroyed).toBeFalse();
    });

    it("settles every first-output waiter on close and ignores writes from the old session", async () => {
      Pty.prototype.ready.and.callThrough();
      const session = new Pty();
      const launching = session.launch({ file: "mock" });
      await session.booted();
      const waiting = session.ready();
      session.kill();
      const writes = session.process.stdin.write.calls.count();
      session.write("late");
      session.resize(120, 40);
      expect(session.process.stdin.write.calls.count()).toBe(writes);
      await expectAsync(waiting).toBeRejectedWithError(/closed before readiness/);
      await expectAsync(launching).toBeRejectedWithError(/closed before readiness/);
    });

    it("shares one launch and detaches the exited shell before later host messages", async () => {
      const session = new Pty();
      const first = session.launch({ file: "one" });
      const second = session.launch({ file: "two" });
      expect(first).toBe(second);
      await first;
      const messages = spawnMessages(session.process);
      expect(messages.length).toBe(1);
      expect(messages[0].payload.file).toBe("one");
      const exited = jasmine.createSpy("exit");
      const data = jasmine.createSpy("data");
      session.onExit(exited);
      session.onData(data);
      const emit = (type, payload) =>
        session.process.stdout.emit("data", { id: session.id, type, payload });
      emit("exit", { exitCode: 0 });
      emit("exit", { exitCode: 1 });
      emit("data", "late");
      expect(exited).toHaveBeenCalledOnceWith(0);
      expect(data).not.toHaveBeenCalled();
      expect(session.destroyed).toBeTrue();
      expect(session.host.destroyed).toBeFalse();
    });

    it("runs every session on one worker by default", async () => {
      let first = new Pty();
      let second = new Pty();
      await Promise.all([first.booted(), second.booted()]);

      expect(workerProcesses.length).toBe(1);
      expect(first.host).toBe(second.host);
      expect(first.id).not.toBe(second.id);
    });

    it("gives a session its own worker when asked", async () => {
      let shared = new Pty();
      let isolated = new Pty(undefined, { dedicated: true });
      await Promise.all([shared.booted(), isolated.booted()]);

      expect(workerProcesses.length).toBe(2);
      expect(isolated.host).not.toBe(shared.host);
    });

    // Killing one terminal must leave the others alone, which is the whole
    // hazard of sharing a process between them.
    it("keeps the shared worker alive when one session is killed", async () => {
      let first = new Pty();
      let second = new Pty();
      await Promise.all([first.launch({ file: "sh" }), second.launch({ file: "sh" })]);

      first.kill();

      expect(first.host.destroyed).toBe(false);
      expect(workerProcesses[0].stdin.end).not.toHaveBeenCalled();
      expect(second.host.destroyed).toBe(false);
    });

    // A worker of its own has nothing left to do once its one session is gone,
    // and the worker only exits when its stdin closes.
    it("ends a dedicated worker once its session is killed", async () => {
      let pty = new Pty(undefined, { dedicated: true });
      await pty.launch({ file: "sh" });

      pty.kill();

      expect(pty.host.destroyed).toBe(true);
      expect(workerProcesses[0].stdin.end).toHaveBeenCalled();
    });

    it("ends the shared worker when it is released", async () => {
      let pty = new Pty();
      await pty.booted();

      PtyHost.releaseShared();

      expect(pty.host.destroyed).toBe(true);
      expect(workerProcesses[0].stdin.end).toHaveBeenCalled();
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
      expect(replacement.host).not.toBe(old.host);
      expect(replacement.destroyed).toBeFalse();
      expect(replacement.host.destroyed).toBeFalse();
    });

    it("stops being handed to new sessions", async () => {
      let pty = new Pty();
      await pty.booted();
      expect(PtyHost.hasShared()).toBe(true);

      pty.process.emit("exit", 1, null);

      expect(pty.host.destroyed).toBe(true);
      expect(PtyHost.hasShared()).toBe(false);
      expect(pty.process.kill).not.toHaveBeenCalled();

      let next = new Pty();
      await next.booted();
      expect(workerProcesses.length).toBe(2);
      expect(next.host).not.toBe(pty.host);
    });

    it("tells every session running on it", async () => {
      let first = new Pty();
      let second = new Pty();
      await Promise.all([first.booted(), second.booted()]);
      let errors = [];
      first.onError((error) => errors.push(error));
      second.onError((error) => errors.push(error));

      first.process.emit("exit", 1, null);

      expect(errors.length).toBe(2);
      expect(errors[0].message).toContain("code 1");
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

      expect(error.message).toContain("read EIO");
    });

    // Deliberate teardown ends the process too, and has nothing to report.
    it("stays quiet when the host was ended on purpose", async () => {
      let pty = new Pty();
      await pty.booted();
      let errors = [];
      pty.onError((error) => errors.push(error));

      PtyHost.releaseShared();
      pty.process.emit("exit", 0, null);

      expect(errors.length).toBe(0);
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
      return worker.stdin.write.calls
        .allArgs()
        .map(([raw]) => JSON.parse(raw))
        .filter((message) => message.type === "kill");
    }

    // A program that spawns its own helpers leaves more than one level behind,
    // which is as much as enumerating the shell's own children ever reached.
    it("takes the whole tree beneath the shell and ignores a nonzero helper exit", async () => {
      let pty = await launchedPty();
      let sibling = await launchedPty(4243);
      const helper = new EventEmitter();
      const spawn = spyOn(childProcess, "spawn").and.callFake(() => {
        pty.kill();
        pty.forceKill();
        return helper;
      });
      const report = spyOn(require("../lib/log"), "error");
      const data = jasmine.createSpy("retired terminal data");
      pty.onData(data);

      pty.kill();
      expect(pty.destroyed).toBe(true);
      expect(killMessages(pty.process)).toEqual([]);
      pty.process.stdout.emit("data", { type: "data", id: pty.id, payload: "late" });
      expect(data).not.toHaveBeenCalled();
      helper.emit("close", 1, null);

      expect(spawn.calls.allArgs()).toEqual([
        ["taskkill", ["/PID", "4242", "/T", "/F"], { windowsHide: true, stdio: "ignore" }],
      ]);
      expect(killMessages(pty.process)).toEqual([{ type: "kill", id: pty.id, payload: {} }]);
      expect(sibling.destroyed).toBe(false);
      expect(sibling.host.destroyed).toBe(false);
      expect(report).not.toHaveBeenCalled();
      sibling.forceKill();
    });

    it("retires an active session when its shared host ends and waits for every sweep", async () => {
      const first = await launchedPty();
      const second = await launchedPty(4243);
      const firstHelper = new EventEmitter();
      const secondHelper = new EventEmitter();
      spyOn(childProcess, "spawn").and.returnValues(firstHelper, secondHelper);
      const oldWorker = first.process;

      first.kill();
      expect(second.destroyed).toBe(false);
      PtyHost.releaseShared();
      expect(second.destroyed).toBe(true);
      expect(first.host.destroyed).toBe(true);
      expect(oldWorker.stdin.end).not.toHaveBeenCalled();
      expect(oldWorker.kill).not.toHaveBeenCalled();

      const next = new Pty();
      await next.booted();
      expect(next.host).not.toBe(first.host);

      firstHelper.emit("close", 0, null);
      expect(killMessages(oldWorker)).toEqual([{ type: "kill", id: first.id, payload: {} }]);
      expect(oldWorker.kill).not.toHaveBeenCalled();
      secondHelper.emit("close", 0, null);
      expect(killMessages(oldWorker)).toEqual([
        { type: "kill", id: first.id, payload: {} },
        { type: "kill", id: second.id, payload: {} },
      ]);
      expect(oldWorker.stdin.end).toHaveBeenCalledTimes(1);
      expect(oldWorker.kill).toHaveBeenCalledTimes(1);
      expect(next.host.destroyed).toBe(false);
    });

    it("stops a stuck sweep and releases a dedicated worker at the deadline", async () => {
      const pty = await launchedPty(4242, { dedicated: true });
      const helper = new EventEmitter();
      helper.kill = jasmine.createSpy("kill helper");
      spyOn(childProcess, "spawn").and.returnValue(helper);
      const timer = { unref() {} };
      const schedule = spyOn(timers, "setTimeout").and.returnValue(timer);
      const cancel = spyOn(timers, "clearTimeout");

      pty.kill();
      expect(pty.destroyed).toBe(true);
      expect(pty.process.kill).not.toHaveBeenCalled();
      expect(killMessages(pty.process)).toEqual([]);

      const deadlines = schedule.calls
        .allArgs()
        .filter(([, milliseconds]) => milliseconds === 2000);
      expect(deadlines.length).toBe(1);
      deadlines[0]?.[0]();
      expect(cancel).toHaveBeenCalledWith(timer);
      expect(helper.kill).toHaveBeenCalledTimes(1);
      expect(pty.process.kill).toHaveBeenCalledTimes(1);
      helper.emit("close", 0, null);
      expect(killMessages(pty.process)).toEqual([{ type: "kill", id: pty.id, payload: {} }]);
      expect(pty.process.kill).toHaveBeenCalledTimes(1);
    });

    it("keeps a shared worker through a failed sweep until its other session closes", async () => {
      const first = await launchedPty();
      const second = await launchedPty(4243);
      const worker = first.process;
      const helper = new EventEmitter();
      const spawn = spyOn(childProcess, "spawn").and.callFake((_, args) => {
        if (args[1] === "4242") throw new Error("ENOENT");
        return helper;
      });

      PtyHost.releaseShared();
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(killMessages(worker)).toEqual([{ type: "kill", id: first.id, payload: {} }]);
      expect(worker.stdin.end).not.toHaveBeenCalled();
      expect(worker.kill).not.toHaveBeenCalled();

      helper.emit("close", 0, null);
      expect(killMessages(worker).map((message) => message.id)).toEqual([first.id, second.id]);
      expect(worker.stdin.end).toHaveBeenCalledTimes(1);
      expect(worker.kill).toHaveBeenCalledTimes(1);
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    it("leaves the tree alone on every other platform", async () => {
      let pty = await launchedPty();
      Object.defineProperty(process, "platform", { value: "linux" });
      const spawn = spyOn(childProcess, "spawn");

      pty.kill();

      expect(spawn).not.toHaveBeenCalled();
    });

    // Without a shell there is no tree, and a sweep with no root is a
    // `taskkill` aimed at nothing.
    it("sweeps nothing when the shell never reported a pid", async () => {
      let pty = await launchedPty();
      delete pty.meta.pid;
      const spawn = spyOn(childProcess, "spawn");

      pty.kill();

      expect(spawn).not.toHaveBeenCalled();
    });

    it("does not sweep a PID after the worker reports that the shell exited", async () => {
      const pty = await launchedPty();
      const spawn = spyOn(childProcess, "spawn");
      pty.handleMessage({ type: "exit", payload: { exitCode: 0 } });

      pty.kill();

      expect(spawn).not.toHaveBeenCalled();
      expect(pty.destroyed).toBe(true);
    });

    it("survives a sweep that cannot be spawned", async () => {
      let pty = await launchedPty();
      spyOn(childProcess, "spawn").and.throwError("ENOENT");

      expect(() => pty.kill()).not.toThrow();
      expect(pty.destroyed).toBe(true);
    });

    it("reports an asynchronous helper launch failure after closing the session", async () => {
      let pty = await launchedPty();
      const helper = new EventEmitter();
      const failure = new Error("ENOENT");
      spyOn(childProcess, "spawn").and.returnValue(helper);
      const report = spyOn(require("../lib/log"), "error");

      pty.kill();
      expect(pty.destroyed).toBe(true);
      helper.emit("error", failure);
      helper.emit("close", -1, null);

      expect(report.calls.allArgs()).toEqual([
        ["Failed to sweep the terminal's descendants:", failure],
      ]);
    });
  });
});
