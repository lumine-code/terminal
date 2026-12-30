const { describe, beforeEach, it } = require("node:test");
const { Terminal } = require("@xterm/xterm");
const {
  prepareTerminal,
  createElement,
  workingDirectory,
  writeOutput,
} = require("../element-fixture");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("TerminalElement addons", () => {
  beforeEach(async (t) => {
    await prepareTerminal(t);
  });

  describe("createTerminal() addon", () => {
    const { WebLinksAddon } = require("@xterm/addon-web-links");
    const { WebglAddon } = require("@xterm/addon-webgl");
    const { ImageAddon } = require("@xterm/addon-image");
    const { ShellIntegrationAddon } = require("../../lib/shell-integration");
    const { LocalPathLinkProvider } = require("../../lib/link-detection/provider");

    beforeEach((testContext) => {
      testContext.mock.method(Terminal.prototype, "loadAddon");
      testContext.mock.method(Terminal.prototype, "registerLinkProvider");
    });

    describe("shell integration", () => {
      for (const [enabled, title] of [
        [true, "loads the OSC 633 addon when enabled"],
        [false, "keeps the parser available when disabled so a restart can enable injection"],
      ]) {
        it(title, async (t) => {
          lumine.config.set("terminal.shellIntegration.enabled", enabled);
          await createElement(t);
          assert.ok(
            Terminal.prototype.loadAddon.mock.calls.some(
              (call) => call.arguments[0] instanceof ShellIntegrationAddon,
            ),
          );
        });
      }

      it("launches a supported shell with injected arguments and a nonce", async (testContext) => {
        const shell = path.join(
          workingDirectory(),
          process.platform === "win32" ? "bash.exe" : "bash",
        );
        lumine.config.set("terminal.terminal.shell", shell);
        lumine.config.set("terminal.terminal.args", []);
        lumine.config.set("terminal.shellIntegration.enabled", true);
        const terminalElement = await createElement(testContext);
        assert.equal(terminalElement.pty.options.file, shell);
        assert.equal(terminalElement.pty.options.args[0], "--init-file");
        assert.equal(terminalElement.pty.options.options.env.LUMINE_TERMINAL_INJECTION, "1");
        assert.match(
          terminalElement.pty.options.options.env.LUMINE_TERMINAL_NONCE,
          /^[0-9a-f-]{36}$/i,
        );
      });

      it("preserves custom arguments by declining injection", async (testContext) => {
        const shell = path.join(
          workingDirectory(),
          process.platform === "win32" ? "bash.exe" : "bash",
        );
        const args = ["-c", "echo hi"];
        lumine.config.set("terminal.terminal.shell", shell);
        lumine.config.set("terminal.terminal.args", args);
        const terminalElement = await createElement(testContext);
        assert.deepEqual(terminalElement.pty.options.args, args);
        assert.equal(terminalElement.pty.options.options.env.LUMINE_TERMINAL_NONCE, undefined);
      });
    });

    for (const enabled of [true, false]) {
      it(
        enabled
          ? "registers the local path provider when enabled"
          : "does not register the local path provider when disabled",
        async (t) => {
          lumine.config.set("terminal.xterm.localPathDetection", enabled);
          await createElement(t);
          assert.equal(
            Terminal.prototype.registerLinkProvider.mock.calls.some(
              (call) => call.arguments[0] instanceof LocalPathLinkProvider,
            ),
            enabled,
          );
        },
      );
      it(
        enabled ? "loads WebLinks when enabled" : "does not load WebLinks when disabled",
        async (t) => {
          lumine.config.set("terminal.xterm.webLinks", enabled);
          await createElement(t);
          assert.equal(
            Terminal.prototype.loadAddon.mock.calls.some(
              (call) => call.arguments[0] instanceof WebLinksAddon,
            ),
            enabled,
          );
        },
      );
    }

    describe("webgl", () => {
      function stubWebglContext(testContext) {
        let loseContext = testContext.mock.fn();
        let context = {
          getExtension: testContext.mock.fn((name) =>
            name === "WEBGL_lose_context" ? { loseContext } : null,
          ),
        };
        testContext.mock.method(WebglAddon.prototype, "activate", function () {
          this._renderer = { _gl: context, _charAtlas: undefined };
        });
        return { context, loseContext };
      }

      function loadedWebglAddon() {
        return Terminal.prototype.loadAddon.mock.calls.find(
          (call) => call.arguments[0] instanceof WebglAddon,
        )?.arguments[0];
      }

      for (const enabled of [true, false]) {
        it(
          enabled ? "loads WebGL when enabled" : "does not load WebGL when disabled",
          async (t) => {
            lumine.config.set("terminal.xterm.webgl", enabled);
            await createElement(t);
            assert.equal(loadedWebglAddon() instanceof WebglAddon, enabled);
          },
        );
      }

      it("renders output in the DOM and forwards input when no WebGL2 context is available", async (testContext) => {
        const getContext = HTMLCanvasElement.prototype.getContext;
        const contexts = testContext.mock.method(
          HTMLCanvasElement.prototype,
          "getContext",
          function (type, options) {
            return type === "webgl2" ? null : getContext.call(this, type, options);
          },
        );
        const view = await createElement(testContext);
        assert.equal(
          globalThis.callArgs(contexts).some(([type]) => type === "webgl2"),
          true,
        );
        const rows = view.querySelector(".xterm-rows");
        assert.ok(rows);
        await writeOutput(view.terminal, "DOM ready");
        await window.waitForFrames(() => rows.textContent.includes("DOM ready"));
        const input = testContext.mock.method(view.pty, "write", () => {});
        view.terminal.input("ping", true);
        globalThis.assertCalledWith(input, "ping");
      });

      it("releases a partially initialized context and reports the setup error once", async (testContext) => {
        const loseContext = testContext.mock.fn();
        const error = new Error("Cannot subscribe to context loss");
        testContext.mock.method(WebglAddon.prototype, "activate", function () {
          this._renderer = {
            _gl: { getExtension: () => ({ loseContext }) },
            _charAtlas: undefined,
          };
          this.onContextLoss = () => {
            throw error;
          };
        });
        const warn = testContext.mock.method(console, "warn", () => {});
        const view = await createElement(testContext);
        globalThis.assertCalledWith(
          warn,
          "Terminal could not initialize its WebGL renderer:",
          error,
        );
        assert.ok(view.querySelector(".xterm-rows"));
        assert.equal(loseContext.mock.callCount(), 1);
        view.destroy();
        assert.equal(loseContext.mock.callCount(), 1);
      });

      it("releases the WebGL context after terminal disposal", async (testContext) => {
        let { loseContext } = stubWebglContext(testContext);
        let terminalElement = await createElement(testContext);
        let order = [];
        let dispose = terminalElement.terminal.dispose;
        testContext.mock.method(terminalElement.terminal, "dispose", function () {
          order.push("dispose");
          return dispose.call(this);
        });
        loseContext.mock.mockImplementation(() => order.push("lose-context"));

        terminalElement.destroy();

        assert.equal(loseContext.mock.callCount(), 1);
        assert.deepEqual(order, ["dispose", "lose-context"]);
      });

      it("keeps extra sessions on DOM and reuses a released WebGL slot", async (t) => {
        stubWebglContext(t);
        const first = await createElement(t);
        for (let i = 1; i < 16; i++) await createElement(t);
        const count = () =>
          Terminal.prototype.loadAddon.mock.calls.filter(
            ({ arguments: args }) => args[0] instanceof WebglAddon,
          ).length;
        assert.equal(count(), 16);
        const extra = await createElement(t);
        assert.equal(count(), 16);
        assert.ok(extra.terminal.element.querySelector(".xterm-rows"));
        first.destroy();
        await createElement(t);
        assert.equal(count(), 17);
      });

      it("does not lose an already-lost context again", async (testContext) => {
        let { context } = stubWebglContext(testContext);
        await createElement(testContext);
        let addon = loadedWebglAddon();

        addon._onContextLoss.fire();

        assert.equal(context.getExtension.mock.callCount(), 0);
      });

      it("tolerates a missing private renderer or context-loss extension", async (testContext) => {
        let renderers = [undefined, { _gl: { getExtension: () => null }, _charAtlas: undefined }];
        testContext.mock.method(WebglAddon.prototype, "activate", function () {
          this._renderer = renderers.shift();
        });
        let withoutRenderer = await createElement(testContext);
        assert.doesNotThrow(() => withoutRenderer.destroy());

        let withoutExtension = await createElement(testContext);
        assert.doesNotThrow(() => withoutExtension.destroy());
      });
    });

    describe("images", () => {
      function loadedImageAddon() {
        let call = Terminal.prototype.loadAddon.mock.calls.find(
          (call) => call.arguments[0] instanceof ImageAddon,
        );
        return call?.arguments[0];
      }

      for (const enabled of [true, false]) {
        it(
          enabled
            ? "loads the image addon when enabled"
            : "does not load the image addon when disabled",
          async (t) => {
            lumine.config.set("terminal.xterm.images", enabled);
            await createElement(t);
            assert.equal(loadedImageAddon() instanceof ImageAddon, enabled);
          },
        );
      }

      it("takes its storage limit from the config", async (testContext) => {
        lumine.config.set("terminal.xterm.images", true);
        lumine.config.set("terminal.xterm.imageStorageLimit", 42);
        await createElement(testContext);
        assert.equal(loadedImageAddon().storageLimit, 42);
      });

      it("follows the storage limit as it changes", async (testContext) => {
        lumine.config.set("terminal.xterm.images", true);
        lumine.config.set("terminal.xterm.imageStorageLimit", 42);
        await createElement(testContext);
        lumine.config.set("terminal.xterm.imageStorageLimit", 8);
        assert.equal(loadedImageAddon().storageLimit, 8);
      });
    });
  });
});
