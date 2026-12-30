const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("os");
const path = require("path");
const { Terminal } = require("@xterm/xterm");
const { WebLinksAddon } = require("@xterm/addon-web-links");
const { LocalPathLinkProvider } = require("../../lib/link-detection/provider");
const {
  AltLinkController,
  getLinkProviders,
} = require("../../lib/link-detection/alt-link-controller");
const { wait } = require("../helpers");

const WEB_URI = "https://example.com/";

function write(terminal, text) {
  return new Promise((resolve) => terminal.write(text, resolve));
}

describe("AltLinkController", () => {
  let terminal, container, controller, fixtureDir, providers, originalMethods, links, activate;
  let hoveredLink;

  beforeEach(async (t) => {
    fixtureDir = await fs.promises.mkdtemp(
      path.join(fs.realpathSync(os.tmpdir()), "terminal-alt-links-"),
    );
    await fs.promises.writeFile(path.join(fixtureDir, "notes.txt"), "notes");
    activate = t.mock.fn();
    terminal = new Terminal({
      allowProposedApi: true,
      cols: 80,
      rows: 5,
      altClickMovesCursor: true,
      linkHandler: { allowNonHttpProtocols: true, activate },
    });
    terminal.loadAddon(new WebLinksAddon(activate));
    terminal.registerLinkProvider(new LocalPathLinkProvider(terminal, () => fixtureDir, activate));
    providers = getLinkProviders(terminal);
    links = new Map();
    hoveredLink = undefined;
    // Record the public ILink objects received by Linkifier, before wrapping
    // providers. The controller and xterm receive exactly these same objects.
    for (const [index, provider] of providers.entries()) {
      const original = provider.provideLinks;
      provider.provideLinks = function (line, callback) {
        return original.call(this, line, (reply) => {
          if (reply?.length) {
            links.set(index, reply);
            for (const link of reply) {
              const hover = link.hover;
              const leave = link.leave;
              link.hover = function (...args) {
                hoveredLink = this;
                return hover?.apply(this, args);
              };
              link.leave = function (...args) {
                if (hoveredLink === this) hoveredLink = undefined;
                return leave?.apply(this, args);
              };
            }
          }
          callback(reply);
        });
      };
    }
    originalMethods = providers.map((provider) => provider.provideLinks);
    container = document.createElement("div");
    container.style.cssText = "position: fixed; left: 0; top: 0; width: 800px; height: 200px";
    globalThis.attachToDOM(container);
    controller = new AltLinkController(terminal, container);
    terminal.open(container);
    const rendered = new Promise((resolve) => {
      const subscription = terminal.onRender(() => {
        subscription.dispose();
        resolve();
      });
    });
    await write(
      terminal,
      `${WEB_URI}    plain\r\n\x1b]8;;${WEB_URI}\x07OSC link\x1b]8;;\x07    plain\r\n./notes.txt    plain`,
    );
    await rendered;
  });

  afterEach(async () => {
    controller.dispose();
    terminal.dispose();
    container.remove();
    await fs.promises.rm(fixtureDir, { recursive: true, force: true });
  });

  function mouse(type, column, row, modifiers = {}) {
    const screen = terminal.element.querySelector(".xterm-screen");
    const rect = screen.getBoundingClientRect();
    screen.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        detail: 1,
        clientX: rect.left + ((column - 0.5) * rect.width) / terminal.cols,
        clientY: rect.top + ((row - 0.5) * rect.height) / terminal.rows,
        ...modifiers,
      }),
    );
  }

  function key(type, modifiers = {}) {
    document.dispatchEvent(new KeyboardEvent(type, { key: "Alt", bubbles: true, ...modifiers }));
  }

  function pointerVisible() {
    return terminal.element
      .querySelector(".xterm-screen")
      .classList.contains("xterm-cursor-pointer");
  }

  async function waitForHover(providerIndex) {
    const deadline = Date.now() + 2000;
    while (!hoveredLink || hoveredLink !== links.get(providerIndex)?.[0]) {
      if (Date.now() >= deadline) throw new Error(`Provider ${providerIndex} did not hover`);
      await wait(0);
    }
  }

  function expectDecorations(link, visible) {
    assert.equal(link.decorations.underline, visible);
    assert.equal(link.decorations.pointerCursor, visible);
    assert.equal(pointerVisible(), visible);
  }

  it("finds all three providers without changing their priority order", () => {
    assert.equal(providers.length, 3);
    assert.equal(providers[2] instanceof LocalPathLinkProvider, true);
    const copy = getLinkProviders(terminal);
    copy.pop();
    assert.deepEqual(getLinkProviders(terminal), providers);
  });

  it("fails explicitly if the installed xterm provider boundary changes", () => {
    assert.throws(
      () => getLinkProviders({}),
      (error) =>
        error instanceof Error &&
        error.message === "Terminal: Unsupported xterm link provider API.",
    );
    assert.throws(
      () => getLinkProviders({ _core: { _linkProviderService: { linkProviders: [{}] } } }),
      Error,
    );
  });

  for (const [name, row, providerIndex] of [
    ["URL", 1, 1],
    ["OSC 8", 2, 0],
    ["local path", 3, 2],
  ]) {
    it(`updates the stationary ${name} link immediately on Alt press, release and press again`, async () => {
      mouse("mousemove", 2, row);
      await waitForHover(providerIndex);
      const link = links.get(providerIndex)?.[0];
      assert.notEqual(link, undefined);
      expectDecorations(link, false);
      key("keydown", { altKey: true });
      expectDecorations(link, true);
      key("keyup");
      expectDecorations(link, false);
      key("keydown", { altKey: true });
      expectDecorations(link, true);
    });

    it(`opens the ${name} once on Alt-left-click without emitting cursor movement`, async (t) => {
      const data = t.mock.fn();
      terminal.onData(data);
      mouse("mousemove", 2, row, { altKey: true });
      await waitForHover(providerIndex);
      mouse("mousedown", 2, row, { altKey: true });
      assert.equal(terminal.options.altClickMovesCursor, false);
      mouse("mouseup", 2, row, { altKey: true });
      await wait(0);
      assert.equal(activate.mock.callCount(), 1);
      assert.equal(data.mock.callCount(), 0);
      assert.equal(terminal.options.altClickMovesCursor, true);
    });

    it(`preserves Ctrl and Alt on the ${name} without emitting cursor movement`, async (t) => {
      const data = t.mock.fn();
      terminal.onData(data);
      mouse("mousemove", 2, row, { ctrlKey: true, altKey: true });
      await waitForHover(providerIndex);
      mouse("mousedown", 2, row, { ctrlKey: true, altKey: true });
      mouse("mouseup", 2, row, { ctrlKey: true, altKey: true });
      await wait(0);

      assert.equal(activate.mock.callCount(), 1);
      assert.equal(activate.mock.calls.at(-1).arguments[0].ctrlKey, true);
      assert.equal(activate.mock.calls.at(-1).arguments[0].altKey, true);
      assert.equal(data.mock.callCount(), 0);
      assert.equal(terminal.options.altClickMovesCursor, true);
    });

    it(`keeps ordinary and Ctrl/Cmd clicks on the ${name} inactive`, async () => {
      for (const modifiers of [{}, { ctrlKey: true }, { metaKey: true }]) {
        mouse("mousemove", 2, row, modifiers);
        await waitForHover(providerIndex);
        expectDecorations(links.get(providerIndex)[0], false);
        mouse("mousedown", 2, row, modifiers);
        mouse("mouseup", 2, row, modifiers);
      }
      assert.equal(activate.mock.callCount(), 0);
      assert.equal(terminal.options.altClickMovesCursor, true);
    });
  }

  for (const modifiers of [{ shiftKey: true }, { ctrlKey: true, shiftKey: true }]) {
    it(`keeps a detected path inactive with ${modifiers.ctrlKey ? "Ctrl and Shift" : "Shift"}`, async () => {
      mouse("mousemove", 2, 3);
      await waitForHover(2);
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Shift", bubbles: true, ...modifiers }),
      );
      expectDecorations(links.get(2)[0], false);
      mouse("mousedown", 2, 3, modifiers);
      mouse("mouseup", 2, 3, modifiers);
      await wait(0);

      assert.equal(activate.mock.callCount(), 0);
    });

    it(`ignores ${modifiers.ctrlKey ? "Ctrl and Shift" : "Shift"} on a browser link`, async () => {
      mouse("mousemove", 2, 1, modifiers);
      await waitForHover(1);
      expectDecorations(links.get(1)[0], false);
      mouse("mousedown", 2, 1, modifiers);
      mouse("mouseup", 2, 1, modifiers);
      await wait(0);

      assert.equal(activate.mock.callCount(), 0);
    });

    it(`keeps an OSC 8 file link inactive with ${modifiers.ctrlKey ? "Ctrl and Shift" : "Shift"}`, async () => {
      const { pathToFileURL } = require("url");
      const uri = pathToFileURL(path.join(fixtureDir, "notes.txt")).href;
      await write(terminal, `\r\n\x1b]8;;${uri}\x07local\x1b]8;;\x07`);
      mouse("mousemove", 2, 4, modifiers);
      await waitForHover(0);
      expectDecorations(links.get(0)[0], false);
      mouse("mousedown", 2, 4, modifiers);
      mouse("mouseup", 2, 4, modifiers);
      await wait(0);

      assert.equal(activate.mock.callCount(), 0);
    });
  }

  it("restores current Alt decorations when a cached link is entered again on the same row", async () => {
    mouse("mousemove", 2, 1, { altKey: true });
    await waitForHover(1);
    assert.equal(pointerVisible(), true);
    mouse("mousemove", 30, 1, { altKey: true });
    assert.equal(pointerVisible(), false);
    key("keyup");
    mouse("mousemove", 2, 1);
    expectDecorations(links.get(1)[0], false);
    key("keydown", { altKey: true });
    expectDecorations(links.get(1)[0], true);
    mouse("mousemove", 30, 1, { altKey: true });
    mouse("mousemove", 2, 1, { altKey: true });
    expectDecorations(links.get(1)[0], true);
  });

  it("moves decorations between links and removes them over plain text", async () => {
    mouse("mousemove", 2, 1, { altKey: true });
    await waitForHover(1);
    assert.equal(pointerVisible(), true);
    mouse("mousemove", 2, 2, { altKey: true });
    await waitForHover(0);
    expectDecorations(links.get(0)[0], true);
    mouse("mousemove", 30, 2, { altKey: true });
    assert.equal(pointerVisible(), false);
  });

  it("clears stationary decorations and restores cursor movement on window blur", async () => {
    mouse("mousemove", 2, 1, { altKey: true });
    await waitForHover(1);
    mouse("mousedown", 2, 1, { altKey: true });
    window.dispatchEvent(new Event("blur"));
    expectDecorations(links.get(1)[0], false);
    assert.equal(terminal.options.altClickMovesCursor, true);
  });

  it("keeps the hovered link available when keyboard focus changes inside the window", async () => {
    mouse("mousemove", 2, 1);
    await waitForHover(1);
    terminal.textarea.dispatchEvent(new Event("blur"));
    key("keydown", { altKey: true });
    expectDecorations(links.get(1)[0], true);
  });

  it("keeps xterm Alt-click cursor movement over ordinary text", async (t) => {
    const data = t.mock.fn();
    terminal.onData(data);
    mouse("mousemove", 30, 3, { altKey: true });
    await wait(30);
    mouse("mousedown", 30, 3, { altKey: true });
    assert.equal(terminal.options.altClickMovesCursor, true);
    mouse("mouseup", 30, 3, { altKey: true });
    assert.equal(activate.mock.callCount(), 0);
    assert.ok(data.mock.callCount() > 0);
  });

  it("keeps cursor movement disabled after leaving during an Alt-link gesture", async () => {
    mouse("mousemove", 2, 1, { altKey: true });
    await waitForHover(1);
    mouse("mousedown", 2, 1, { altKey: true });
    container.dispatchEvent(new MouseEvent("mouseleave"));
    assert.equal(pointerVisible(), false);
    assert.equal(terminal.options.altClickMovesCursor, false);
    document.dispatchEvent(new MouseEvent("mouseup", { altKey: true, button: 0 }));
    // A document capture listener must not restore before SelectionService's
    // own mouseup listener has run.
    assert.equal(terminal.options.altClickMovesCursor, false);
    await wait(0);
    assert.equal(terminal.options.altClickMovesCursor, true);
  });

  it("does not end a link gesture on a secondary release", async () => {
    mouse("mousemove", 2, 1, { altKey: true });
    await waitForHover(1);
    mouse("mousedown", 2, 1, { altKey: true });
    document.dispatchEvent(new MouseEvent("mouseup", { button: 2, buttons: 1 }));
    await wait(0);
    assert.equal(terminal.options.altClickMovesCursor, false);
    document.dispatchEvent(new MouseEvent("mouseup", { button: 0 }));
    await wait(0);
    assert.equal(terminal.options.altClickMovesCursor, true);
  });

  it("preserves a disabled cursor-movement option after an Alt-link gesture", async () => {
    terminal.options.altClickMovesCursor = false;
    mouse("mousemove", 2, 1, { altKey: true });
    await waitForHover(1);
    mouse("mousedown", 2, 1, { altKey: true });
    mouse("mouseup", 2, 1, { altKey: true });
    await wait(0);
    assert.equal(terminal.options.altClickMovesCursor, false);
  });

  it("leaves ordinary mouse selection available across a link", async () => {
    mouse("mousemove", 2, 1);
    await waitForHover(1);
    mouse("mousedown", 2, 1);
    mouse("mousemove", 10, 1, { buttons: 1 });
    mouse("mouseup", 10, 1);
    assert.ok(terminal.getSelection().length > 1);
    assert.equal(activate.mock.callCount(), 0);
  });

  it("restores providers and removes key listeners when disposed, allowing recreation", async () => {
    mouse("mousemove", 2, 1, { altKey: true });
    await waitForHover(1);
    mouse("mousedown", 2, 1, { altKey: true });
    controller.dispose();
    expectDecorations(links.get(1)[0], false);
    assert.equal(terminal.options.altClickMovesCursor, true);
    assert.deepEqual(
      providers.map((provider) => provider.provideLinks),
      originalMethods,
    );
    key("keydown", { altKey: true });
    assert.equal(pointerVisible(), false);
    controller = new AltLinkController(terminal, container);
    mouse("mousemove", 2, 2);
    await waitForHover(0);
    key("keydown", { altKey: true });
    expectDecorations(links.get(0)[0], true);
  });
});

describe("AltLinkController asynchronous providers", () => {
  let terminal, controller, element, finish, callback, originalLink, originalCallbacks, provider;

  beforeEach((t) => {
    element = document.createElement("div");
    globalThis.attachToDOM(element);
    originalLink = {
      text: WEB_URI,
      range: { start: { x: 1, y: 1 }, end: { x: 20, y: 1 } },
      activate: t.mock.fn(),
      hover: t.mock.fn(),
      leave: t.mock.fn(),
      dispose: t.mock.fn(),
    };
    originalCallbacks = { ...originalLink };
    provider = {
      provideLinks: (_line, done) => {
        finish = done;
      },
    };
    terminal = {
      options: { altClickMovesCursor: true },
      _core: { _linkProviderService: { linkProviders: [provider] } },
    };
    controller = new AltLinkController(terminal, element);
    callback = t.mock.fn();
  });

  afterEach(() => {
    controller.dispose();
    element.remove();
  });

  function move(altKey) {
    element.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, altKey }));
  }

  it("uses current released Alt state for a delayed reply", () => {
    move(true);
    provider.provideLinks(1, callback);
    document.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt" }));
    finish([originalLink]);
    const link = callback.mock.calls.at(-1).arguments[0][0];
    assert.equal(link.decorations.underline, false);
    assert.equal(link.decorations.pointerCursor, false);
    assert.equal(link.text, originalLink.text);
    assert.equal(link.range, originalLink.range);
  });

  for (const event of ["mouseleave", "blur"]) {
    it(`keeps late replies undecorated after ${event}`, () => {
      move(true);
      provider.provideLinks(1, callback);
      (event === "blur" ? window : element).dispatchEvent(new Event(event));
      finish([originalLink]);
      const link = callback.mock.calls.at(-1).arguments[0][0];
      assert.equal(link.decorations.underline, false);
      assert.equal(link.decorations.pointerCursor, false);
    });
  }

  it("drops replies after disposal", () => {
    provider.provideLinks(1, callback);
    controller.dispose();
    finish([originalLink]);
    assert.equal(callback.mock.callCount(), 0);
  });

  it("preserves provider callbacks, their receiver and arguments", () => {
    move(true);
    provider.provideLinks(1, callback);
    finish([originalLink]);
    const link = callback.mock.calls.at(-1).arguments[0][0];
    const event = new MouseEvent("mouseup", { altKey: true, button: 0 });
    link.hover(event, WEB_URI);
    link.leave(event, WEB_URI);
    link.activate(event, WEB_URI);
    link.dispose();
    for (const method of ["hover", "leave", "activate"]) {
      assert.deepEqual(globalThis.callArgs(originalCallbacks[method]), [[event, WEB_URI]]);
      assert.equal(originalCallbacks[method].mock.calls.at(-1).this, originalLink);
    }
    assert.equal(originalCallbacks.dispose.mock.callCount(), 1);
  });
});
