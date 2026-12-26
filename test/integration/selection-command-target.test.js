const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Terminal selection command origin", () => {
  let main, origin, focused, terminal;
  beforeEach(async (t) => {
    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, name, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    main = (await lumine.packages.activatePackage("terminal")).mainModule;
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    origin = await lumine.workspace.open();
    origin.setText("owned origin\n");
    origin.setSelectedBufferRange([
      [0, 0],
      [0, 12],
    ]);
    lumine.workspace.getActivePane().splitRight();
    focused = await lumine.workspace.open();
    focused.setText("owned focused\n");
    focused.setSelectedBufferRange([
      [0, 0],
      [0, 13],
    ]);
    assert.equal(lumine.workspace.getActiveTextEditor(), focused);
    assert.notEqual(origin.element.closest("lumine-workspace"), null);
    terminal = { paste: t.mock.fn(), run: t.mock.fn() };
    const getActiveTerminalResult = terminal;
    t.mock.method(main, "getActiveTerminal", () => getActiveTerminalResult);
    t.mock.method(main, "performOnActiveTerminal", (operation) => operation(terminal));
  });
  afterEach(async () => {
    origin?.destroy();
    focused?.destroy();
    await lumine.packages.deactivatePackage("terminal");
  });
  for (const [command, method] of [
    ["insert-selected-text", "paste"],
    ["run-selected-text", "run"],
  ]) {
    it(`takes ${command} from its actual non-active editor origin`, () => {
      lumine.commands.dispatch(origin.element, `terminal:${command}`);
      assert.deepEqual(
        terminal[method].mock.calls.map((call) => call.arguments),
        [["owned origin"]],
      );
    });
    it(`keeps ${command} workspace-menu fallback on the active editor`, () => {
      lumine.commands.dispatch(lumine.views.getView(lumine.workspace), `terminal:${command}`);
      assert.deepEqual(
        terminal[method].mock.calls.map((call) => call.arguments),
        [["owned focused"]],
      );
    });
  }

  it("checks selection command availability without extracting text or starting a terminal", (t) => {
    const selectedText = t.mock.method(origin, "getSelectedText");
    const rangeText = t.mock.method(origin.getBuffer(), "getTextInRange");
    const lineText = t.mock.method(origin, "lineTextForBufferRow");
    const open = t.mock.method(main, "openTerminal", () => {});
    main.getActiveTerminal.mock.mockImplementation(() => null);
    assert.equal(
      lumine.commands.canDispatch(origin.element, "terminal:insert-selected-text"),
      false,
    );
    assert.equal(lumine.commands.canDispatch(origin.element, "terminal:run-selected-text"), true);
    assert.equal(selectedText.mock.callCount(), 0);
    assert.equal(lineText.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(lumine.commands.dispatch(origin.element, "terminal:insert-selected-text"), null);
    assert.equal(selectedText.mock.callCount(), 0);
    assert.equal(rangeText.mock.callCount(), 0);
  });

  it("does not borrow the main editor from an explicitly empty command context", () => {
    assert.equal(main.editorForSelection({ target: lumine.workspace.element, context: {} }), null);
  });

  for (const selected of [true, false]) {
    it(`rejects oversized ${selected ? "selection" : "line"} input before reads or terminal creation`, async (t) => {
      lumine.config.set("terminal.maximumEditorInputLength", 1024);
      origin.setText("x".repeat(2048));
      if (selected) origin.selectAll();
      else origin.setCursorBufferPosition([0, 0]);
      const selectedRead = t.mock.method(origin, "getSelectedText", () => {
        throw new Error("unbounded selection");
      });
      const rangeRead = t.mock.method(origin.getBuffer(), "getTextInRange", () => {
        throw new Error("unbounded range");
      });
      const lineRead = t.mock.method(origin, "lineTextForBufferRow", () => {
        throw new Error("unbounded line");
      });
      const cursor = origin.getCursorBufferPosition();
      assert.equal(await main.runSelection({ target: origin.element }), false);
      assert.equal(selectedRead.mock.callCount(), 0);
      assert.equal(rangeRead.mock.callCount(), 0);
      assert.equal(lineRead.mock.callCount(), 0);
      assert.equal(main.performOnActiveTerminal.mock.callCount(), 0);
      assert.equal(terminal.run.mock.callCount(), 0);
      assert.deepEqual(origin.getCursorBufferPosition(), cursor);
      assert.equal(
        lumine.notifications
          .getNotifications()
          .some((notification) => notification.getMessage().includes("input budget")),
        true,
      );
      selectedRead.mock.restore();
      rangeRead.mock.restore();
      lineRead.mock.restore();
    });
  }

  it("reads just the latest selection without observing or moving any cursor", async (t) => {
    lumine.config.set("terminal.maximumEditorInputLength", 1024);
    const previous = "x".repeat(4096);
    const command = "  left 😀  \r\n\r\n  right  ";
    origin.setText(previous + " " + command + "\r\n\r\n");
    origin.setSelectedBufferRanges([
      [
        [0, 0],
        [0, previous.length],
      ],
      [
        [0, previous.length + 1],
        [4, 0],
      ],
    ]);
    const ranges = origin.getSelectedBufferRanges();
    const read = t.mock.method(origin.getBuffer(), "getTextInRange");
    const observe = t.mock.method(origin, "onDidChangeSelectionBufferRange");
    const line = t.mock.method(origin.getBuffer(), "lineForRow");

    assert.equal(await main.insertSelection({ target: origin.element }), true);
    assert.deepEqual(
      terminal.paste.mock.calls.map((call) => call.arguments),
      [[command]],
    );
    assert.deepEqual(
      read.mock.calls.map((call) => call.arguments),
      [[ranges[1]]],
    );
    assert.equal(line.mock.callCount(), 0);
    assert.equal(observe.mock.callCount(), 0);
    assert.deepEqual(origin.getSelectedBufferRanges(), ranges);
  });

  it("checks UTF-16 and CRLF against the limit before trimming terminal line breaks", async (t) => {
    lumine.config.set("terminal.maximumEditorInputLength", 1024);
    origin.setText("😀".repeat(511) + "a\r\n");
    origin.selectAll();
    const read = t.mock.method(origin.getBuffer(), "getTextInRange");
    assert.equal(await main.runSelection({ target: origin.element }), false);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(terminal.run.mock.callCount(), 0);
  });

  it("advances the captured source only after a terminal accepts its line", async () => {
    origin.setSelectedBufferRange([
      [0, 0],
      [0, 0],
    ]);
    terminal.run.mock.mockImplementation(() => false);
    await main.runSelection({ target: origin.element });
    assert.ok(origin.getCursorBufferPosition().row === 0);
    terminal.run.mock.mockImplementation(() => true);
    await main.runSelection({ target: origin.element });
    assert.equal(origin.getCursorBufferPosition().row, 1);
  });

  it("does not move a cursor that changed while a terminal was opening", async () => {
    origin.setText("first\nsecond\nthird\n");
    origin.setCursorBufferPosition([0, 0]);
    let finish;
    const ready = new Promise((resolve) => {
      finish = resolve;
    });
    main.performOnActiveTerminal.mock.mockImplementation(async (operation) => {
      await ready;
      return operation(terminal);
    });
    const pending = main.runSelection({ target: origin.element });
    origin.setCursorBufferPosition([1, 2]);
    finish();
    await pending;
    assert.deepEqual(
      terminal.run.mock.calls.map((call) => call.arguments),
      [["first"]],
    );
    assert.deepEqual(origin.getCursorBufferPosition().toArray(), [1, 2]);
  });

  it("does not send a late selection after its editor closes", async () => {
    let finish;
    const ready = new Promise((resolve) => {
      finish = resolve;
    });
    main.performOnActiveTerminal.mock.mockImplementation(async (operation) => {
      await ready;
      return operation(terminal);
    });
    const pending = main.runSelection({ target: origin.element });
    origin.destroy();
    finish();
    assert.equal(await pending, false);
    assert.equal(terminal.run.mock.callCount(), 0);
  });
});
