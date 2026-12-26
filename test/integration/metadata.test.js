const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { TerminalModel } = require("../../lib/model");

describe("Terminal metadata", () => {
  let model;

  beforeEach(async () => {
    model = new TerminalModel({ uri: "terminal://metadata-test", terminals: new Set() });
    await model.ready();
  });

  afterEach(() => model.destroy());

  it("describes the live working directory without treating it as a file", () => {
    const directory = require("node:os").tmpdir();
    model.setCwd(directory);
    const rows = model.getMetadata()[0].rows;
    assert.equal(rows.find((row) => row.id === "cwd").value, directory);
    assert.equal(model.getPath, undefined);
    assert.equal(model.element, undefined);
  });

  it("invalidates directory changes and releases observation on disposal", (t) => {
    const changed = t.mock.fn();
    const subscription = model.onDidChangeMetadata(changed);
    model.setCwd(require("node:os").tmpdir());
    assert.ok(changed.mock.callCount() > 0);
    subscription.dispose();
    changed.mock.resetCalls();
    model.setCwd(undefined);
    assert.equal(changed.mock.callCount(), 0);
  });

  it("honors cancellation and exposes no retired metadata", (t) => {
    const controller = new AbortController();
    controller.abort();
    assert.throws(() => model.getMetadata({ signal: controller.signal }));
    const closed = t.mock.fn();
    model.onDidDestroy(closed);
    model.destroy();
    model.destroy();
    assert.equal(closed.mock.callCount(), 1);
    assert.deepEqual(model.getMetadata(), []);
    assert.equal(model.setCwd(require("node:os").tmpdir()), false);
  });
});
