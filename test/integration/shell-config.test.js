const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Terminal shell configuration", () => {
  const shellKey = "terminal.terminal.shell";
  const legacyMarker = "terminal.autoShellSet";
  let originalShell, originalMarker, originalComspec;
  let configWrites, storageReads, storageWrites, storageRemovals;

  async function activate(t) {
    const pack = await lumine.packages.loadPackage("terminal");
    const utils = require(path.join(pack.path, "lib", "utils"));
    if (!(typeof utils.isWindows?.mock?.callCount === "function"))
      t.mock.method(utils, "isWindows", () => true);
    const active = await lumine.packages.activatePackage("terminal");
    assert.equal(active.mainModule.activated, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  function expectNoAutomaticWrites() {
    assert.deepEqual(
      configWrites.mock.calls.map((call) => call.arguments).filter(([key]) => key === shellKey),
      [],
    );
    assert.deepEqual(
      storageReads.mock.calls.map((call) => call.arguments).filter(([key]) => key === legacyMarker),
      [],
    );
    assert.deepEqual(
      storageWrites.mock.calls
        .map((call) => call.arguments)
        .filter(([key]) => key === legacyMarker),
      [],
    );
    assert.deepEqual(
      storageRemovals.mock.calls
        .map((call) => call.arguments)
        .filter(([key]) => key === legacyMarker),
      [],
    );
  }

  beforeEach(async (t) => {
    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, name, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    await lumine.packages.deactivatePackage("terminal");
    await lumine.packages.loadPackage("terminal");
    originalShell = lumine.config.get(shellKey);
    originalMarker = localStorage.getItem(legacyMarker);
    originalComspec = process.env.COMSPEC;
    process.env.COMSPEC = "C:\\Windows\\System32\\cmd.exe";
    lumine.config.set(shellKey, "");
    localStorage.removeItem(legacyMarker);
    configWrites = t.mock.method(lumine.config, "set");
    const storagePrototype = Object.getPrototypeOf(localStorage);
    storageReads = t.mock.method(storagePrototype, "getItem");
    storageWrites = t.mock.method(storagePrototype, "setItem");
    storageRemovals = t.mock.method(storagePrototype, "removeItem");
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("terminal");
    lumine.config.set(shellKey, originalShell);
    if (originalMarker === null) localStorage.removeItem(legacyMarker);
    else localStorage.setItem(legacyMarker, originalMarker);
    if (originalComspec === undefined) delete process.env.COMSPEC;
    else process.env.COMSPEC = originalComspec;
  });

  it("keeps a blank shell after activation without a browser storage marker", async (t) => {
    await activate(t);

    assert.equal(lumine.config.get(shellKey), "");
    expectNoAutomaticWrites();
  });

  it("keeps a shell blank after the user clears it and the package reactivates", async (t) => {
    lumine.config.set(shellKey, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    await activate(t);
    lumine.config.set(shellKey, "");
    await lumine.packages.deactivatePackage("terminal");
    configWrites.mock.resetCalls();
    storageReads.mock.resetCalls();
    storageWrites.mock.resetCalls();
    storageRemovals.mock.resetCalls();

    await activate(t);

    assert.equal(lumine.config.get(shellKey), "");
    expectNoAutomaticWrites();
  });

  it("preserves an explicitly configured shell that matches COMSPEC", async (t) => {
    lumine.config.set(shellKey, process.env.COMSPEC);
    configWrites.mock.resetCalls();

    await activate(t);

    assert.equal(lumine.config.get(shellKey), process.env.COMSPEC);
    expectNoAutomaticWrites();
  });

  it("does not depend on an old browser storage marker", async (t) => {
    localStorage.setItem(legacyMarker, "true");
    storageWrites.mock.resetCalls();

    await activate(t);

    assert.equal(lumine.config.get(shellKey), "");
    expectNoAutomaticWrites();
  });
});
