const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Terminal service payload ownership", () => {
  let main, state, hub, leases, consumers;
  const definitions = [
    ["launcher", "1.0.0", "consumeLauncher", "getLauncher"],
    ["open-external", "1.0.0", "consumeOpenExternal", "getOpenExternal"],
    ["mcp.bridge", "1.1.0", "consumeMcpBridge", "getMcpBridge"],
  ];
  beforeEach(async (t) => {
    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, name, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    const pack = await lumine.packages.activatePackage("terminal");
    main = pack.mainModule;
    state = require(path.join(pack.path, "lib", "runtime-state"));
    hub = new lumine.packages.serviceHub.constructor();
    leases = [];
    consumers = [];
  });
  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    for (const consumer of consumers) consumer.dispose();
    await lumine.packages.deactivatePackage("terminal");
  });
  for (const [service, version, method, getter] of definitions) {
    it(`preserves shared ${service} payload until the last actual Hub edge`, () => {
      const first = hub.consume(service, `^${version}`, (payload) => main[method](payload));
      consumers.push(first);
      const payload = {};
      leases.push(hub.provide(service, version, payload));
      consumers.push(hub.consume(service, `^${version}`, (value) => main[method](value)));
      first.dispose();
      assert.equal(state[getter](), payload);
    });
    it(`restores the latest surviving ${service} edge in actual A-B-A order`, () => {
      consumers.push(hub.consume(service, `^${version}`, (payload) => main[method](payload)));
      const a = {},
        b = {};
      leases.push(hub.provide(service, version, a), hub.provide(service, version, b));
      const newest = hub.provide(service, version, a);
      leases.push(newest);
      newest.dispose();
      assert.equal(state[getter](), b);
    });
    it(`retires a manual ${service} lease through the actual Package lifetime`, async () => {
      const payload = {};
      const old = main[method](payload);
      await lumine.packages.deactivatePackage("terminal");
      const pack = await lumine.packages.activatePackage("terminal");
      main = pack.mainModule;
      state = require(path.join(pack.path, "lib", "runtime-state"));
      leases.push(main[method](payload));
      old.dispose();
      assert.equal(state[getter](), payload);
    });
  }
  for (const [service, version, method, getter] of definitions.slice(0, 2)) {
    it(`reads the surviving ${service} provider from existing terminal views during cleanup`, () => {
      const earlier = {};
      const current = {};
      let observed;
      consumers.push(
        hub.consume(service, "^1", (value) => ({
          dispose() {
            if (value === current) observed = state[getter]();
          },
        })),
        hub.consume(service, "^1", main[method].bind(main)),
      );
      leases.push(hub.provide(service, version, earlier));
      const replacement = hub.provide(service, version, current);
      assert.equal(state[getter](), current);
      replacement.dispose();
      assert.equal(observed, earlier);
    });
  }
  it("declines a retained actual terminal facade after Package retirement", async (t) => {
    const facade = main.provideTerminal();
    await lumine.packages.deactivatePackage("terminal");
    const run = t.mock.method(main, "runCommands", async () => {});
    const open = t.mock.method(main, "openTerminal", async () => {});
    await facade.run("owned-command-never-spawned");
    await facade.open();
    assert.equal(run.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
  });
  it("keeps current facade delegation available", async (t) => {
    const run = t.mock.method(main, "runCommands", async () => {});
    const facade = main.provideTerminal();
    await facade.run("owned-command-never-spawned");
    globalThis.assertCalledWith(run, "owned-command-never-spawned");
  });
});
