const { describe, beforeEach, it } = require("node:test");
const { isDeepStrictEqual } = require("node:util");
const { TerminalElement } = require("../../lib/element");
const { PtyHost } = require("../../lib/pty");
const { configSchema } = require("../../package.json");
const { wait } = require("../helpers");
const { prepareTerminal, createElement, createUnstartedElement } = require("../element-fixture");
const assert = require("node:assert/strict");

describe("TerminalElement lifecycle", () => {
  let element;
  beforeEach(async (t) => {
    await prepareTerminal(t);
    element = await createElement(t);
  });

  it("initializes", () => {
    assert.ok(element.terminal);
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
      const { promise: readyResult2, resolve: release } = Promise.withResolvers();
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
        refresh.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [0, view.terminal.rows - 1]),
        ),
      );
      view.destroy();
      refresh.mock.resetCalls();
      target.refresh(0, target.rows - 1);
      assert.equal(refresh.mock.callCount(), 0);
    });
  });

  describe("showNotification()", () => {
    it("keeps diagnostic paths literal in the banner and below the global heading", (testContext) => {
      const detail = String.raw`Command: C:\Programs\[shell]\_launch <unknown>`;
      testContext.mock.method(lumine.notifications, "addError", () => {});
      element.showNotification("Failed to start terminal", "error", { detail, force: true });
      assert.deepEqual(globalThis.callArgs(lumine.notifications.addError), [
        [
          "Failed to start terminal",
          {
            detail,
          },
        ],
      ]);
      const inlineDetail = element.querySelector(".terminal__notification-detail");
      assert.equal(inlineDetail.textContent, detail);
      assert.equal(inlineDetail.children.length, 0);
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

  it("searches a prefilled query once and clears highlights on toggle", async (t) => {
    const palette = element.findPalette;
    const next = t.mock.method(palette.searchAddon, "findNext", () => true);
    const clear = t.mock.method(palette.searchAddon, "clearDecorations");
    await element.showFind("example");
    assert.equal(next.mock.callCount(), 1);
    assert.equal(palette.refs.search.getText(), "example");
    await palette.toggle();
    assert.equal(clear.mock.callCount(), 1);
    assert.equal(palette.visible, false);
  });

  it("does not revive a pending search after it closes", async (t) => {
    const palette = element.findPalette;
    const next = t.mock.method(palette.searchAddon, "findNext", () => true);
    const opening = element.showFind("old");
    await palette.hide();
    await opening;
    assert.equal(next.mock.callCount(), 0);
    await element.showFind("new");
    assert.equal(next.mock.callCount(), 1);
    assert.equal(next.mock.calls[0].arguments[0], "new");
  });

  describe("updateTheme()", () => {
    it("keeps the initial atlas and shares colors only within a theme notification", async (t) => {
      const other = await createElement(t, "terminal://second-theme/");
      const flush = t.mock.method(element, "flushXtermRender");
      const palettes = new Map();
      element.updateTheme(palettes);
      assert.equal(flush.mock.callCount(), 0);
      assert.equal(palettes.size, 1);
      const style = t.mock.method(window, "getComputedStyle");
      const rootReads = () =>
        style.mock.calls.filter(({ arguments: args }) => args[0] === document.documentElement)
          .length;
      other.updateTheme(palettes);
      assert.equal(rootReads(), 0);
      other.updateTheme(new Map());
      assert.equal(rootReads(), 1);
    });

    it("uses the current theme after a delayed shell environment loads", async (t) => {
      lumine.config.set("terminal.appearance.theme", "Base16 Tomorrow Dark");
      const other = await createUnstartedElement(t, "terminal://waiting-for-environment/");
      t.mock.method(other, "waitForShellEnvironment", async () => {
        lumine.config.set("terminal.appearance.theme", "Base16 Tomorrow Light");
      });
      await other.createTerminal();
      assert.equal(other.terminal.options.theme.background, "#ffffff");
      assert.equal(
        other.style.getPropertyValue("--terminal-internal-operative-background-color"),
        "#ffffff",
      );
    });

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
      const property = "--terminal-internal-operative-background-color";
      assert.equal(element.style.getPropertyValue(property), "#1d1f21");
      assert.equal(getComputedStyle(element.div.terminal).getPropertyValue(property), "#1d1f21");

      lumine.config.set("terminal.appearance.theme", "Base16 Tomorrow Light");
      element.updateTheme();
      assert.equal(element.terminal.options.theme.background, "#ffffff");
      assert.equal(element.style.backgroundColor, "rgb(255, 255, 255)");
      assert.equal(getComputedStyle(element.div.terminal).getPropertyValue(property), "#ffffff");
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
});
