const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { createXtermRuntimeLoader } = require("../../lib/xterm-runtime");

describe("Terminal native xterm runtime loader", () => {
  const constructors = {
    Terminal: class Terminal {},
    FitAddon: class FitAddon {},
    WebLinksAddon: class WebLinksAddon {},
    WebglAddon: class WebglAddon {},
    LigaturesAddon: class LigaturesAddon {},
    SearchAddon: class SearchAddon {},
    ImageAddon: class ImageAddon {},
  };

  function moduleFor(specifier) {
    return specifier === "@xterm/addon-fit" ? constructors : { default: constructors };
  }

  it("shares pending imports and resolved constructors across terminal callers", async (t) => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const importer = t.mock.fn(async (specifier) => {
      await gate;
      return moduleFor(specifier);
    });
    const load = createXtermRuntimeLoader(importer);
    const first = load();
    assert.equal(load(), first);
    release();
    assert.deepEqual(await first, constructors);
    assert.equal(await load(), await first);
    assert.equal(importer.mock.callCount(), 7);
  });

  it("retries a rejected module load instead of retaining the failed promise", async () => {
    const failure = new Error("Runtime import failed");
    let fail = true;
    const load = createXtermRuntimeLoader(async (specifier) => {
      if (fail) throw failure;
      return moduleFor(specifier);
    });
    await assert.rejects(
      load(),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );
    fail = false;
    assert.deepEqual(await load(), constructors);
  });
});
