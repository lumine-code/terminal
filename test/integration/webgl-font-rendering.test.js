const { describe, before, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Terminal } = require("@xterm/xterm");
const { WebglAddon } = require("@xterm/addon-webgl");
const { loadWebglRenderer } = require("../../lib/webgl-renderer");

function write(terminal, text) {
  return new Promise((resolve) => terminal.write(text, resolve));
}

function render(terminal) {
  return new Promise((resolve) => {
    const subscription = terminal.onRender(() => {
      subscription.dispose();
      resolve();
    });
    terminal.refresh(0, terminal.rows - 1);
  });
}

// Measure actual pixels with an independent, canonical CSS font declaration.
// Reading options or the atlas's font string cannot detect a rejected canvas
// font assignment: the cell grid can be correct while every glyph stays 10px.
function referenceGlyphSize(font, char) {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const context = canvas.getContext("2d");
  context.font = font;
  context.fillStyle = "white";
  context.fillText(char, 32, 128);
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  let left = canvas.width;
  let right = -1;
  let top = canvas.height;
  let bottom = -1;
  for (let y = 0; y < canvas.height; y++) {
    for (let x = 0; x < canvas.width; x++) {
      if (data[(y * canvas.width + x) * 4 + 3] > 0) {
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
  }
  return { x: right - left + 1, y: bottom - top + 1 };
}

// Probe independently so a broken addon on a capable machine still fails.
function supportsWebgl2() {
  const gl = document.createElement("canvas").getContext("webgl2", {
    antialias: false,
    depth: false,
  });
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  return Boolean(gl);
}

function expectDomFonts(terminal) {
  const rows = terminal.element.querySelector(".xterm-rows").children;
  for (const [index, weight, style] of [
    [0, "400", "normal"],
    [1, "700", "normal"],
    [2, "400", "italic"],
  ]) {
    const glyph = rows[index].firstElementChild;
    assert.equal(glyph.textContent, "H");
    const css = getComputedStyle(glyph);
    assert.equal(css.fontFamily, terminal.options.fontFamily);
    assert.equal(css.fontSize, `${terminal.options.fontSize}px`);
    assert.equal(css.fontWeight, weight);
    assert.equal(css.fontStyle, style);
    assert.equal(
      css.color,
      terminal.options.theme.foreground === "#eeeeee" ? "rgb(238, 238, 238)" : "rgb(255, 255, 255)",
    );
    assert.ok(glyph.getBoundingClientRect().width > 0);
  }
}

describe("Terminal font rendering", () => {
  let terminal, webgl, container;
  let webglAvailable;

  before(() => {
    webglAvailable = supportsWebgl2();
  });

  beforeEach(() => {
    container = document.createElement("div");
    container.style.cssText = "position: fixed; left: 0; top: 0; width: 800px; height: 300px";
    globalThis.attachToDOM(container);
    terminal = new Terminal({
      allowProposedApi: true,
      cols: 20,
      rows: 5,
      fontFamily: "monospace",
      fontSize: 24,
      fontWeight: "normal",
      fontWeightBold: "bold",
      customGlyphs: false,
      theme: { foreground: "#ffffff", background: "#000000" },
    });
    terminal.open(container);
    webgl = loadWebglRenderer(terminal, WebglAddon);
    assert.equal(Boolean(webgl), webglAvailable);
  });

  afterEach(() => {
    terminal?.dispose();
    webgl?.dispose();
    container?.remove();
  });

  async function expectRenderedFonts(target = terminal, targetRenderer = webgl) {
    await write(target, "\x1b[H\x1b[0mH\r\n\x1b[1mH\r\n\x1b[0;3mH\x1b[0m");
    await render(target);
    if (!webglAvailable) return expectDomFonts(target);
    const renderer = targetRenderer.addon._renderer;
    const atlas = renderer._charAtlas;
    assert.ok(atlas);
    assert.equal(renderer._gl.isContextLost(), false);
    const config = atlas._config;
    const size = target.options.fontSize * config.devicePixelRatio;
    for (const [row, style] of [
      [0, "normal"],
      [1, "bold"],
      [2, "italic"],
    ]) {
      const cell = target.buffer.active.getLine(row).getCell(0);
      const glyph = atlas._cacheMap.get(cell.getCode(), cell.bg, cell.fg, cell.extended.ext);
      assert.ok(glyph);
      const reference = referenceGlyphSize(`${style} ${size}px ${target.options.fontFamily}`, "H");
      // Atlas background removal can discard the faintest antialiasing pixels.
      assert.ok(Math.abs(glyph.size.x - reference.x) <= 2);
      assert.ok(Math.abs(glyph.size.y - reference.y) <= 2);
    }
    return atlas;
  }

  it("renders regular, bold and italic glyphs at the configured size and family", async () => {
    await expectRenderedFonts();
  });

  it("keeps fonts correct when size, family and theme change", async () => {
    let previous = await expectRenderedFonts();
    for (const options of [
      { fontSize: 32 },
      { fontFamily: "serif" },
      { theme: { foreground: "#eeeeee", background: "#111111" } },
    ]) {
      terminal.options = options;
      const atlas = await expectRenderedFonts();
      if (webglAvailable) assert.notEqual(atlas, previous);
      previous = atlas;
    }
  });

  it("renders at the new device pixel ratio after real window zoom", async () => {
    const original = await expectRenderedFonts();
    const originalRatio = window.devicePixelRatio;
    let zoomed = false;
    try {
      await lumine.window.zoomIn();
      zoomed = true;
      await window.waitForFrames(
        () =>
          window.devicePixelRatio !== originalRatio &&
          (!webglAvailable ||
            webgl.addon._renderer._charAtlas._config.devicePixelRatio === window.devicePixelRatio),
        { description: "terminal renderer to follow the new window pixel ratio" },
      );
      const atlas = await expectRenderedFonts();
      assert.notEqual(window.devicePixelRatio, originalRatio);
      if (webglAvailable) {
        assert.notEqual(atlas, original);
        assert.equal(atlas._config.devicePixelRatio, window.devicePixelRatio);
        assert.notEqual(atlas._config.devicePixelRatio, original._config.devicePixelRatio);
      }
    } finally {
      if (zoomed) await lumine.window.zoomOut();
    }
  });

  it("restores text and selection on the first frame after WebGL loss", async () => {
    await write(terminal, "keep me");
    terminal.select(0, 0, 4);
    await render(terminal);
    const gl = webgl?.addon._renderer._gl;
    const loss = gl?.getExtension("WEBGL_lose_context");
    if (gl) {
      if (loss) {
        let notified = false;
        gl.canvas.addEventListener(
          "webglcontextlost",
          () => {
            notified = true;
          },
          { once: true },
        );
        loss.loseContext();
        await window.waitForFrames(() => notified, {
          description: "lose the live terminal WebGL context",
        });
      } else {
        gl.canvas.dispatchEvent(new Event("webglcontextlost"));
      }
      assert.equal(webgl.addon, undefined);
      await new Promise(requestAnimationFrame);
    }
    assert.ok(terminal.element.querySelector(".xterm-rows").textContent.includes("keep me"));
    assert.equal(terminal.getSelection(), "keep");
    await write(terminal, "!");
    await render(terminal);
    assert.ok(terminal.element.querySelector(".xterm-rows").textContent.includes("keep me!"));
  });

  it("keeps a second terminal rendering after its peer is disposed", async () => {
    const atlas = await expectRenderedFonts();
    const secondContainer = document.createElement("div");
    container.appendChild(secondContainer);
    const second = new Terminal({ ...terminal.options });
    second.open(secondContainer);
    const secondWebgl = loadWebglRenderer(second, WebglAddon);
    try {
      assert.equal(Boolean(secondWebgl), webglAvailable);
      const shared = await expectRenderedFonts(second, secondWebgl);
      if (webglAvailable) assert.equal(shared, atlas);
      terminal.dispose();
      webgl?.dispose();
      webgl = undefined;
      terminal = undefined;
      secondWebgl?.addon.clearTextureAtlas();
      const current = await expectRenderedFonts(second, secondWebgl);
      if (webglAvailable) assert.equal(current, atlas);
    } finally {
      second.dispose();
      secondWebgl?.dispose();
    }
  });
});
