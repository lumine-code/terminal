const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Terminal native renderer retirement", () => {
  let root, element, model, palette, addon, gate;
  beforeEach(async (t) => {
    element = model = palette = addon = gate = null;
    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, name, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    const pack = await lumine.packages.activatePackage("terminal");
    root = path.join(pack.path, "lib");
    require("@lumine-code/etch").setScheduler(lumine.views);
  });
  afterEach(async () => {
    gate?.();
    element?.destroy();
    model?.destroy();
    await palette?.destroy();
    addon?.dispose();
    await lumine.packages.deactivatePackage("terminal");
  });
  it("does not register native observers or config listeners after model readiness retires", async (t) => {
    const { TerminalModel } = require(path.join(root, "model"));
    const { TerminalElement } = require(path.join(root, "element"));
    model = new TerminalModel({ uri: "terminal://owned-retirement/", terminals: new Set() });
    await model.ready();
    const readiness = new Promise((resolve) => (gate = resolve));
    const readyResult = readiness;
    t.mock.method(model, "ready", () => readyResult);
    const NativeObserver = window.ResizeObserver;
    const observe = t.mock.method(window, "ResizeObserver", function (...args) {
      return new NativeObserver(...args);
    });
    const config = t.mock.method(lumine.config, "onDidChange");
    element = TerminalElement.create();
    const initializing = element.initialize(model);
    element.destroy();
    observe.mock.resetCalls();
    config.mock.resetCalls();
    gate();
    await initializing;
    assert.equal(observe.mock.callCount(), 0);
    assert.equal(config.mock.callCount(), 0);
    assert.equal(element.initialized, false);
  });
  it("retires the real search addon's result subscription and its mini editor", async (t) => {
    const FindPalette = require(path.join(root, "find-palette"));
    const { SearchAddon } = require(path.join(root, "../node_modules/@xterm/addon-search"));
    addon = new SearchAddon();
    let subscription;
    const listen = addon.onDidChangeResults.bind(addon);
    const onDidChangeResultsResult = (callback) => {
      subscription = listen(callback);
      t.mock.method(subscription, "dispose");
      return subscription;
    };
    t.mock.getter(addon, "onDidChangeResults", () => onDidChangeResultsResult);
    palette = new FindPalette(addon);
    globalThis.attachToDOM(palette.element);
    await palette.show();
    const editor = palette.refs.search;
    assert.equal(editor.isDestroyed(), false);
    await palette.destroy();
    assert.ok(subscription.dispose.mock.callCount() > 0);
    assert.equal(editor.isDestroyed(), true);
  });
  it("shares the current Core bridge with the constructor retained by the native registry", async () => {
    const { TerminalElement } = require(path.join(root, "element"));
    await lumine.packages.deactivatePackage("terminal");
    const pack = await lumine.packages.activatePackage("terminal");
    const bridge = { getBridgePortWhenReady: async () => 4321 };
    const provider = lumine.packages.serviceHub.provide("mcp.bridge", { "1.1.0": bridge });
    try {
      assert.equal(pack.mainModule.activated, true);
      assert.equal(customElements.get("terminal-view"), TerminalElement);
      assert.equal(TerminalElement.mcpBridge, bridge);
    } finally {
      provider.dispose();
    }
  });
  it("routes current Core external services through the retained native constructor", async (t) => {
    const { TerminalElement } = require(path.join(root, "element"));
    await lumine.packages.deactivatePackage("terminal");
    const pack = await lumine.packages.activatePackage("terminal");
    root = path.join(pack.path, "lib");
    const { TerminalModel } = require(path.join(root, "model"));
    model = new TerminalModel({ uri: "terminal://owned-current-service/", terminals: new Set() });
    await model.ready();
    element = TerminalElement.create();
    await element.initialize(model);
    const service = {
      openExternal: t.mock.fn(async () => ""),
      showInFolder: t.mock.fn(async () => ""),
    };
    const provider = lumine.packages.serviceHub.provide("open-external", { "1.0.0": service });
    try {
      const directory = path.join(process.env.LUMINE_HOME, "tmp");
      await element.activateLocalPathLink({ ctrlKey: true, altKey: true, button: 0 }, directory);
      assert.deepEqual(
        service.openExternal.mock.calls.map((call) => call.arguments),
        [[directory]],
      );
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
    } finally {
      provider.dispose();
    }
  });
});
