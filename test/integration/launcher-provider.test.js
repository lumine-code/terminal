const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const { activatePackage } = require("../helpers");

describe("Terminal Launcher provider", () => {
  let main, provider, consumer, items;

  beforeEach(async () => {
    main = (await activatePackage()).mainModule;
    items = [];
    consumer = lumine.packages.serviceHub.consume("launcher.provider", "^1.0.0", (value) => {
      if (value.id === "terminal") provider = value;
    });
  });

  afterEach(() => {
    consumer.dispose();
    for (const item of items) item.destroy();
  });

  it("publishes a synchronous provider that creates fresh unattached terminal models", async (t) => {
    assert.partialDeepStrictEqual(provider, { id: "terminal", label: "Terminal" });
    const open = t.mock.method(lumine.workspace, "open");
    const pane = lumine.workspace.getCenter().getActivePane();
    const activeItem = pane.getActiveItem();
    const first = await provider.create({ pane });
    const second = await provider.create({ pane });
    items.push(first, second);

    const { TerminalModel } = require("../../lib/model");
    assert.equal(first instanceof TerminalModel, true);
    assert.equal(first.initialized, true);
    assert.notEqual(first.getURI(), second.getURI());
    assert.equal(main.terminals.has(first), true);
    assert.equal(first.element, undefined);
    assert.ok(!lumine.workspace.paneForItem(first));
    assert.equal(pane.getActiveItem(), activeItem);
    assert.equal(open.mock.callCount(), 0);
  });

  it("resolves the directory from the requested pane instead of the global active item", async () => {
    const source = path.join(__dirname, "../../spec", "launcher-provider-spec.js");
    const pane = { getActiveItem: () => ({ getPath: () => source }) };
    const item = await provider.create({ pane });
    items.push(item);

    assert.equal(item.cwd, require("node:path").resolve(__dirname, "../../spec"));
  });

  it("inherits the source terminal working directory", async () => {
    const pane = { getActiveItem: () => ({ cwd: os.tmpdir() }) };
    const item = await provider.create({ pane });
    items.push(item);

    assert.equal(item.cwd, os.tmpdir());
  });

  it("does not allocate a terminal for an aborted request", async () => {
    const controller = new AbortController();
    controller.abort();
    const before = new Set(main.terminals);

    await assert.rejects(provider.create({ signal: controller.signal }));
    assert.deepEqual(main.terminals, before);
  });

  it("releases a terminal when cancellation arrives during initialization", async (t) => {
    const controller = new AbortController();
    const { TerminalModel } = require("../../lib/model");
    const initialize = TerminalModel.prototype.initialize;
    let created;
    t.mock.method(TerminalModel.prototype, "initialize", async function () {
      created = this;
      await initialize.call(this);
      controller.abort();
    });

    await assert.rejects(provider.create({ signal: controller.signal }));
    assert.equal(main.terminals.has(created), false);
  });

  it("rejects a retained provider after the package generation retires", async () => {
    const retained = provider;
    await lumine.packages.deactivatePackage("terminal");
    main = (await activatePackage()).mainModule;
    const before = new Set(main.terminals);

    await assert.rejects(
      retained.create(),
      (error) => error instanceof Error && error.message === "Terminal is no longer active.",
    );
    assert.deepEqual(main.terminals, before);
  });
});
