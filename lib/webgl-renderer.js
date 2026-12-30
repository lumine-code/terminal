const { normalizeWebglFonts } = require("./webgl-font-compatibility");

// In the desktop renderer, a seventeenth terminal context can evict
// the oldest one. Let further terminals keep their working DOM renderer.
const MAX_CONTEXTS = 16;
const contexts = new WeakMap();

// xterm opens with a DOM renderer. Its addon manager registers WebGL before
// activation, so even a failed attempt must dispose the addon to unregister it.
function loadWebglRenderer(terminal, WebglAddon) {
  const owner = terminal.element.ownerDocument;
  let pool = contexts.get(owner);
  if (!pool) contexts.set(owner, (pool = { used: 0 }));
  if (pool.used >= MAX_CONTEXTS) return;
  let addon;
  let fonts;

  // xterm normally waits three seconds for restoration. Retire the
  // addon during capture, before it starts that timer. Its disposal
  // installs xterm's DOM renderer on the same buffer and selection.
  function onLoss() {
    retire(true);
  }

  function retire(contextLost) {
    if (!addon) return;
    const current = addon;
    addon = undefined;
    pool.used--;
    const context = current._renderer?._gl;
    context?.canvas?.removeEventListener("webglcontextlost", onLoss, true);
    fonts?.dispose();
    fonts = undefined;
    current.dispose();
    if (!contextLost && !context?.isContextLost?.()) {
      context?.getExtension?.("WEBGL_lose_context")?.loseContext();
    }
  }

  try {
    addon = new WebglAddon();
    pool.used++;
    terminal.loadAddon(addon);
    fonts = normalizeWebglFonts(addon, owner);
    addon._renderer?._gl?.canvas?.addEventListener("webglcontextlost", onLoss, true);
    addon.onContextLoss(onLoss);
  } catch (error) {
    retire(false);
    // xterm throws this when getContext("webgl2") returns null. Keep other
    // failures visible, including changes to the private font adapter API.
    if (error?.message !== "WebGL2 not supported null") {
      console.warn("Terminal could not initialize its WebGL renderer:", error);
    }
    return;
  }

  return {
    get addon() {
      return addon;
    },
    dispose() {
      retire(false);
    },
  };
}

module.exports = { loadWebglRenderer };
