const { describe, beforeEach, afterEach, it } = require("node:test");
const { prepareTerminal, createElement } = require("../element-fixture");
const assert = require("node:assert/strict");

describe("TerminalElement keyboard input", () => {
  let element;
  beforeEach(async (t) => {
    await prepareTerminal(t);
    element = await createElement(t);
  });

  describe("clipboard keyboard conventions", () => {
    it("leaves the platform copy keystroke for Lumine instead of writing a control character", (testContext) => {
      let onKey = testContext.mock.fn();
      element.terminal.onKey(onKey);
      testContext.mock.method(lumine.clipboard, "write", () => {});
      let isDarwin = process.platform === "darwin";
      let event = new KeyboardEvent("keydown", {
        key: isDarwin ? "c" : "C",
        code: "KeyC",
        ctrlKey: !isDarwin,
        metaKey: isDarwin,
        shiftKey: !isDarwin,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperties(event, {
        keyCode: { value: 67 },
        which: { value: 67 },
      });

      element.terminal.textarea.dispatchEvent(event);

      assert.equal(onKey.mock.callCount(), 0);
      assert.equal(event.defaultPrevented, true);
      assert.ok(lumine.clipboard.write.mock.callCount() > 0);
    });
  });

  describe("workspace picker keyboard conventions", () => {
    let leases;

    beforeEach(() => {
      leases = [];
      globalThis.attachToDOM(lumine.workspace.getElement());
      lumine.workspace.getElement().appendChild(element);
    });

    afterEach(() => {
      for (const lease of leases) lease.dispose();
    });

    function key({ key, code, keyCode, shiftKey = false, platformModifier = false }) {
      const darwin = platformModifier && process.platform === "darwin";
      const event = new KeyboardEvent("keydown", {
        key,
        code,
        ctrlKey: !darwin,
        metaKey: darwin,
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperties(event, {
        keyCode: { value: keyCode },
        which: { value: keyCode },
      });
      element.terminal.textarea.dispatchEvent(event);
      return event;
    }

    for (const [command, shortcut, event] of [
      ["launcher:open", "cmdorctrl-o", { key: "o", code: "KeyO", keyCode: 79 }],
      [
        "launcher:new",
        "cmdorctrl-shift-n",
        { key: "N", code: "KeyN", keyCode: 78, shiftKey: true },
      ],
    ]) {
      it(`routes ${command} from the actual xterm textarea without sending it to the shell`, (testContext) => {
        const handler = testContext.mock.fn();
        const input = testContext.mock.fn();
        leases.push(
          lumine.commands.add("lumine-workspace", { [command]: handler }),
          lumine.keymaps.add("terminal-picker-spec", {
            "lumine-workspace": { [shortcut]: command },
          }),
          element.terminal.onData(input),
        );

        key({ ...event, platformModifier: true });

        assert.equal(handler.mock.callCount(), 1);
        assert.equal(input.mock.callCount(), 0);
      });
    }

    it("keeps configured terminal commands ahead of shell control characters", (testContext) => {
      const handler = testContext.mock.fn();
      const input = testContext.mock.fn();
      leases.push(
        lumine.commands.add("terminal-view", { "terminal:spec": handler }),
        lumine.keymaps.add("terminal-priority-spec", {
          "terminal-view": { "ctrl-e": "terminal:spec" },
        }),
        element.terminal.onData(input),
      );

      key({ key: "e", code: "KeyE", keyCode: 69 });

      assert.equal(handler.mock.callCount(), 1);
      assert.equal(input.mock.callCount(), 0);
    });

    it("keeps ordinary Ctrl+C available to the shell", (testContext) => {
      const input = testContext.mock.fn();
      leases.push(element.terminal.onData(input));

      key({ key: "c", code: "KeyC", keyCode: 67 });

      globalThis.assertCalledWith(input, "\u0003");
    });
  });
});
