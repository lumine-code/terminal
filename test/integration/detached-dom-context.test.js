const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("terminal commands across DOM realms", () => {
  let main, extra;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("terminal")).mainModule;
    extra = await lumine.workspace.openEditorWindow({ show: false });
  });
  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
    await lumine.packages.deactivatePackage("terminal");
  });
  it("resolves native auxiliary elements as command targets", () => {
    const terminal = extra.getDocument().createElement("terminal-view");
    const target = extra.getDocument().createElement("button");
    terminal.appendChild(target);
    assert.equal(main.inferTerminalElement({ target }), terminal);
    const input = extra.getDocument().createElement("input");
    assert.deepEqual(main.describeFocus(input), { type: "element", element: input });
  });
  it("uses the clicked item from the auxiliary window for the terminal directory", async (t) => {
    const workspace = lumine.workspace;
    const pane = extra.getEditorContainer().getActivePane();
    const item = await workspace.open(__filename, { pane, opener: "text-editor" });
    const activeItem = await workspace.open(undefined, { pane });
    const control = extra.getDocument().createElement("div");
    const target = control.appendChild(extra.getDocument().createElement("span"));
    pane.getElement().appendChild(control);
    const registration = workspace.addPaneItemTarget(control, item);
    const open = t.mock.method(main, "openNewTerminal", () => {});
    try {
      await lumine.commands.dispatch(target, "terminal:open");

      assert.equal(pane.getActiveItem(), activeItem);
      assert.equal(open.mock.callCount(), 1);
      assert.equal(open.mock.calls[0].arguments[0]?.cwd, item.getPath());
    } finally {
      registration.dispose();
      control.remove();
    }
  });
  it("passes the pane in the terminal's auxiliary window to Launcher", async (t) => {
    const pane = extra.getEditorContainer().getActivePane();
    const { TerminalElement } = require("../../lib/element");
    const terminal = TerminalElement.create();
    const open = t.mock.fn(async () => {});
    const provider = lumine.packages.serviceHub.provide("launcher", "1.0.0", {
      open,
      create: async () => {},
    });
    try {
      pane.getElement().appendChild(terminal);
      const path = "diagnostic.js";

      await terminal.activateLocalPathLink({ altKey: true, button: 0 }, path);

      assert.deepEqual(
        open.mock.calls.map((call) => call.arguments),
        [[{ path, pane }]],
      );
    } finally {
      terminal.remove();
      provider.dispose();
    }
  });
  it("restores the command window's focus after another window updates global history", (t) => {
    const local = extra.getDocument().createElement("input");
    const other = document.createElement("input");
    extra.getElement().appendChild(local);
    lumine.workspace.getElement().appendChild(other);
    local.focus();
    local.dispatchEvent(new (extra.getDOMWindow().FocusEvent)("focusin", { bubbles: true }));
    assert.equal(extra.getDocument().activeElement, local);
    assert.deepEqual(main.previousFocusByDocument.get(extra.getDocument()), {
      type: "element",
      element: local,
    });
    other.focus();
    const restore = t.mock.method(local, "focus");
    const steal = t.mock.method(other, "focus");
    assert.equal(main.unfocus({ target: extra.getElement() }), true);
    assert.ok(restore.mock.callCount() > 0);
    assert.equal(steal.mock.callCount(), 0);
    other.remove();
  });
});
