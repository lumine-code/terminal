const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("terminal startup restoration", () => {
  let pack, model;

  beforeEach(async () => {
    if (lumine.packages.getLoadedPackage("terminal"))
      await lumine.packages.unloadPackage("terminal", { serialize: false });
    pack = lumine.packages.loadPackage("terminal");
    pack.initializeForExternalUse("startup restoration spec");
    lumine.config.set("terminal.behavior.relaunchTerminalsOnStartup", true);
  });

  afterEach(async () => {
    model?.destroy();
    model = null;
    if (lumine.packages.getLoadedPackage("terminal"))
      await lumine.packages.unloadPackage("terminal", { serialize: false });
  });

  it("restores a terminal before activation and retains its collection afterwards", async () => {
    model = pack.mainModule.deserializeTerminalModel({ uri: "terminal://startup-restored" });
    const terminals = model.terminals;
    assert.equal(terminals.has(model), true);
    await lumine.packages.activatePackage("terminal");
    assert.equal(pack.mainModule.terminals, terminals);
    assert.equal(pack.mainModule.terminals.has(model), true);
  });

  it("provides restored terminal views and releases them if startup stops", async (t) => {
    require("../helpers").stubPty(t.mock);
    model = pack.mainModule.deserializeTerminalModel({ uri: "terminal://startup-view" });
    const element = lumine.views.getView(model);
    assert.equal(element.tagName, "TERMINAL-VIEW");
    assert.equal(model.getElement(), element);
    t.mock.method(element, "destroy");
    await pack.deactivate();
    assert.equal(model.terminals.size, 0);
    assert.ok(element.destroy.mock.callCount() > 0);
  });
});
