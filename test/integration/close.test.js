const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { activatePackage, stubPty, wait } = require("../helpers");

describe("closing from a focused terminal", () => {
  let terminalPackage, terminal, centerEditor;

  beforeEach(async (t) => {
    await lumine.reset();
    lumine.keymaps.loadBundledKeymaps();
    const packageInstance = await activatePackage();
    terminalPackage = packageInstance.mainModule;
    lumine.config.unset("terminal.behavior.prioritizedCommands");
    await lumine.updateProcessEnvAndTriggerHooks();
    globalThis.attachToDOM(lumine.workspace.getElement());
    stubPty(t.mock);
    t.mock.method(HTMLTextAreaElement.prototype, "addEventListener");
    centerEditor = await lumine.workspace.open();
  });

  afterEach(async () => {
    const remainingPane = lumine.workspace.paneForItem(terminal);
    if (remainingPane) await remainingPane.destroyItem(terminal);
  });

  async function openTerminal(container) {
    terminal = await terminalPackage.openInCenterOrDock(container);
    await terminal.ready();
    await terminal.element.createTerminal();
    await wait(0);
  }

  it("shows a loading view on dispatch and leaves focus with the editor after PTY readiness", async (t) => {
    const workspace = lumine.workspace;
    const dock = workspace.getBottomDock();
    const environment = Promise.withResolvers();
    const whenShellEnvironmentLoadedResult = environment.promise;
    t.mock.method(
      lumine.runtime,
      "whenShellEnvironmentLoaded",
      () => whenShellEnvironmentLoadedResult,
    );
    centerEditor.getElement().focus();
    const focused = document.activeElement;

    lumine.commands.dispatch(workspace.getElement(), "terminal:open-bottom-dock");
    terminal = dock.getActivePaneItem();
    assert.equal(dock.isVisible(), true);
    assert.equal(terminal.element.querySelector("[role=status]").textContent, "Starting terminal…");
    assert.equal(document.activeElement, terminal.element);

    workspace.getCenter().getActivePane().activate();
    assert.equal(document.activeElement, focused);

    environment.resolve();
    await terminal.element.ready();
    assert.equal(terminal.element.querySelector(".dock-loading"), null);
    assert.equal(document.activeElement, focused);
  });

  it("moves focus from the startup retry button into the terminal once it is ready", async (t) => {
    const workspace = lumine.workspace;
    lumine.commands.dispatch(workspace.getElement(), "terminal:open-bottom-dock");
    terminal = workspace.getBottomDock().getActivePaneItem();
    const element = terminal.element;
    let attempts = 0;
    const retry = Promise.withResolvers();
    t.mock.method(element, "waitForShellEnvironment", () => {
      if (++attempts === 1) return Promise.reject(new Error("Shell environment unavailable"));
      return retry.promise;
    });

    await assert.rejects(
      element.ready(),
      (error) => error instanceof Error && error.message === "Shell environment unavailable",
    );
    const button = element.querySelector(".terminal__btn-restart");
    button.focus();
    button.click();
    assert.equal(document.activeElement, element);

    retry.resolve();
    await element.ready();
    assert.equal(document.activeElement, element.terminal.textarea);
  });

  it("reveals and focuses a restored terminal in a hidden side dock", async () => {
    const workspace = lumine.workspace;
    const dock = workspace.getRightDock();
    terminal = terminalPackage.deserializeTerminalModel({ uri: terminalPackage.generateUri() });
    await workspace.open(terminal, { location: "right", activatePane: false });
    assert.equal(dock.isVisible(), false);

    terminalPackage.focus();
    assert.equal(dock.isVisible(), true);
    assert.equal(workspace.getActivePane(), workspace.paneForItem(terminal));

    await terminal.element.ready();
    assert.equal(document.activeElement, terminal.element.terminal.textarea);
  });

  function closeKeystroke(target, { shell = false } = {}) {
    const isDarwin = !shell && process.platform === "darwin";
    const event = new KeyboardEvent("keydown", {
      key: "w",
      code: "KeyW",
      ctrlKey: !isDarwin,
      metaKey: isDarwin,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperties(event, {
      keyCode: { value: 87 },
      which: { value: 87 },
      target: { value: target },
    });
    return event;
  }

  function deliverToXterm(event) {
    // Invoke xterm's registered DOM handler directly because the test window
    // captures native Ctrl+W to exit before it can reach the textarea.
    const listener = HTMLTextAreaElement.prototype.addEventListener.mock.calls.find(
      (call) => call.this === event.target && call.arguments[0] === "keydown",
    ).arguments[1];
    return listener(event);
  }

  it("delivers Ctrl+W to the shell when its terminal is in a dock", async (t) => {
    await openTerminal(lumine.workspace.getRightDock());
    const textarea = terminal.element.terminal.textarea;
    const onData = t.mock.fn();
    terminal.element.terminal.onData(onData);
    const event = closeKeystroke(textarea, { shell: true });
    deliverToXterm(event);

    assert.ok(onData.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["\x17"])));
    assert.notEqual(lumine.workspace.paneForItem(terminal), undefined);
    assert.equal(centerEditor.isDestroyed(), false);
  });

  it("closes the terminal when it is an editor tab in the center", async (t) => {
    await openTerminal(lumine.workspace.getCenter());
    assert.equal(terminal.element.classList.contains("tab-content-separated"), false);
    lumine.config.set("terminal.behavior.prioritizedCommands", []);
    const event = closeKeystroke(terminal.element.terminal.textarea);
    const onData = t.mock.fn();
    terminal.element.terminal.onData(onData);
    assert.equal(deliverToXterm(event), false);
    assert.equal(onData.mock.callCount(), 0);

    lumine.keymaps.handleKeyboardEvent(event);
    await wait(0);

    assert.equal(event.defaultPrevented, true);
    assert.equal(lumine.workspace.paneForItem(terminal), undefined);
    assert.equal(centerEditor.isDestroyed(), false);
  });

  it("honors an explicit priority override for the editor close command in a dock", async (t) => {
    await openTerminal(lumine.workspace.getRightDock());
    lumine.config.set("terminal.behavior.prioritizedCommands", ["core:close"]);
    const event = closeKeystroke(terminal.element.terminal.textarea);
    const onData = t.mock.fn();
    terminal.element.terminal.onData(onData);

    assert.equal(deliverToXterm(event), false);
    assert.equal(onData.mock.callCount(), 0);
    lumine.keymaps.handleKeyboardEvent(event);
    await wait(0);

    assert.notEqual(lumine.workspace.paneForItem(terminal), undefined);
    assert.equal(centerEditor.isDestroyed(), true);
  });

  it("uses the terminal's current container after moving its tab", async (t) => {
    await openTerminal(lumine.workspace.getRightDock());
    const element = terminal.element;
    assert.equal(element.classList.contains("tab-content-separated"), true);
    const pane = lumine.workspace.paneForItem(terminal);
    const centerPane = lumine.workspace.getCenter().getActivePane();
    const event = closeKeystroke(terminal.element.terminal.textarea);
    const onData = t.mock.fn();
    terminal.element.terminal.onData(onData);
    deliverToXterm(event);
    if (process.platform !== "darwin")
      assert.ok(onData.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["\x17"])));
    onData.mock.resetCalls();

    pane.moveItemToPane(terminal, centerPane);
    centerPane.activateItem(terminal);
    await wait(0);
    assert.equal(terminal.element, element);
    assert.equal(element.classList.contains("tab-content-separated"), false);
    onData.mock.resetCalls();
    assert.equal(deliverToXterm(event), false);
    assert.equal(onData.mock.callCount(), 0);

    const dockPane = lumine.workspace.getRightDock().getActivePane();
    centerPane.moveItemToPane(terminal, dockPane);
    dockPane.activateItem(terminal);
    await wait(0);
    assert.equal(terminal.element, element);
    assert.equal(element.classList.contains("tab-content-separated"), true);
    deliverToXterm(event);
    if (process.platform !== "darwin")
      assert.ok(onData.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["\x17"])));
  });

  it("closes the center editor from the dock terminal's search field", async () => {
    await openTerminal(lumine.workspace.getRightDock());
    await terminal.element.findPalette.show();
    const searchEditor = terminal.element.findPalette.refs.search.getElement();
    assert.equal(searchEditor.hasAttribute("mini"), true);

    lumine.keymaps.handleKeyboardEvent(closeKeystroke(searchEditor));
    await wait(0);

    assert.notEqual(lumine.workspace.paneForItem(terminal), undefined);
    assert.equal(centerEditor.isDestroyed(), true);
  });
});
