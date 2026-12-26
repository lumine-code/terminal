const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { normalizeWebglFonts } = require("../../lib/webgl-font-compatibility");

describe("Terminal WebGL canvas font compatibility", () => {
  // Exercise both browser behaviors even after Electron fixes the regression.
  class Context {
    constructor(rejectWhitespace = true) {
      this.rejectWhitespace = rejectWhitespace;
      this.value = "10px sans-serif";
    }

    get font() {
      return this.value;
    }

    set font(value) {
      this.lastAssignment = value;
      if (typeof value === "string" && this.rejectWhitespace && /^\s/.test(value)) return;
      this.value = String(value)
        .trim()
        .replace(/^normal /, "");
    }
  }

  function documentFor(rejectWhitespace) {
    return {
      createElement: () => ({ getContext: () => new Context(rejectWhitespace) }),
    };
  }

  function atlas(t) {
    return { _tmpCtx: new Context(), clearTexture: t.mock.fn() };
  }

  it("does not adapt renderers on browsers that already accept leading whitespace", (t) => {
    const current = atlas(t);
    const renderer = { _charAtlas: current };
    const original = Object.getOwnPropertyDescriptor(renderer, "_charAtlas");
    const lease = normalizeWebglFonts({ _renderer: renderer }, documentFor(false));
    assert.deepEqual(Object.getOwnPropertyDescriptor(renderer, "_charAtlas"), original);
    assert.equal(Object.hasOwn(current._tmpCtx, "font"), false);
    assert.equal(current.clearTexture.mock.callCount(), 0);
    lease.dispose();
  });

  it("normalizes only the atlas context and keeps native font semantics", (t) => {
    const current = atlas(t);
    const renderer = { _charAtlas: current };
    const lease = normalizeWebglFonts({ _renderer: renderer }, documentFor(true));
    try {
      const context = current._tmpCtx;
      context.font = " normal 24px monospace";
      assert.equal(context.font, "24px monospace");
      context.font = "italic bold 24px monospace";
      assert.equal(context.font, "italic bold 24px monospace");
      const value = { toString: () => "18px serif" };
      context.font = value;
      assert.equal(context.lastAssignment, value);
      assert.equal(context.font, "18px serif");
      const unrelated = new Context();
      unrelated.font = " normal 24px monospace";
      assert.equal(unrelated.font, "10px sans-serif");
      assert.equal(Object.hasOwn(Context.prototype, "font"), true);
      assert.equal(current.clearTexture.mock.callCount(), 1);
    } finally {
      lease.dispose();
    }
  });

  it("adapts replacement atlases before their first font assignment", (t) => {
    const renderer = { _charAtlas: undefined };
    const lease = normalizeWebglFonts({ _renderer: renderer }, documentFor(true));
    try {
      for (let index = 0; index < 3; index++) {
        const current = atlas(t);
        renderer._charAtlas = current;
        current._tmpCtx.font = ` normal ${20 + index}px monospace`;
        assert.equal(current._tmpCtx.font, `${20 + index}px monospace`);
        assert.equal(current.clearTexture.mock.callCount(), 1);
      }
    } finally {
      lease.dispose();
    }
    const latest = renderer._charAtlas;
    lease.dispose();
    assert.deepEqual(Object.getOwnPropertyDescriptor(renderer, "_charAtlas"), {
      value: latest,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  });

  it("keeps a shared atlas correct when one of its terminals is disposed", (t) => {
    const shared = atlas(t);
    const first = normalizeWebglFonts({ _renderer: { _charAtlas: shared } }, documentFor(true));
    const secondRenderer = { _charAtlas: shared };
    const second = normalizeWebglFonts({ _renderer: secondRenderer }, documentFor(true));
    try {
      first.dispose();
      shared._tmpCtx.font = " normal 28px monospace";
      assert.equal(shared._tmpCtx.font, "28px monospace");
      assert.equal(shared.clearTexture.mock.callCount(), 1);
      const replacement = atlas(t);
      secondRenderer._charAtlas = replacement;
      replacement._tmpCtx.font = " normal 32px monospace";
      assert.equal(replacement._tmpCtx.font, "32px monospace");
    } finally {
      first.dispose();
      second.dispose();
    }
  });

  it("checks the private xterm boundary explicitly", () => {
    const document = documentFor(true);
    assert.throws(
      () => normalizeWebglFonts({}, document),
      (error) =>
        error instanceof Error &&
        error.message === "Terminal: Unsupported xterm WebGL atlas binding API.",
    );
    assert.throws(
      () => normalizeWebglFonts({ _renderer: { _charAtlas: {} } }, document),
      (error) =>
        error instanceof Error &&
        error.message === "Terminal: Unsupported xterm WebGL atlas font API.",
    );
  });
});
