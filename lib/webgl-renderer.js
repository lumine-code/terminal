const { normalizeWebglFonts } = require("./webgl-font-compatibility");

// xterm opens with a DOM renderer. Its addon manager registers WebGL before
// activation, so even a failed attempt must dispose the addon to unregister it.
function loadWebglRenderer(terminal, WebglAddon) {
  let addon;
  let fonts;

  function retire(contextLost) {
    if (!addon) return;
    const current = addon;
    addon = undefined;
    const context = current._renderer?._gl;
    fonts?.dispose();
    fonts = undefined;
    current.dispose();
    if (!contextLost && !context?.isContextLost?.()) {
      context?.getExtension?.("WEBGL_lose_context")?.loseContext();
    }
  }

  try {
    addon = new WebglAddon();
    terminal.loadAddon(addon);
    fonts = normalizeWebglFonts(addon, terminal.element.ownerDocument);
    addon.onContextLoss(() => retire(true));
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
