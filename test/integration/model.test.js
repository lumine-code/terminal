const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { TerminalModel } = require("../../lib/model");

const fs = require("node:fs/promises");
const path = require("path");
const temp = require("@lumine-code/fs-temp");

temp.track();

describe("TerminalModel", () => {
  let model, pane, element, tmpdir, uri, terminals;

  beforeEach(async (t) => {
    uri = "terminal://some-session-id";
    terminals = new Set();
    model = new TerminalModel({ uri, terminals });
    await model.ready();
    pane = { destroyItem: t.mock.fn(), getActiveItem: t.mock.fn(), activateItem: t.mock.fn() };
    element = {
      destroy: t.mock.fn(),
      refitTerminal: t.mock.fn(),
      focusTerminal: t.mock.fn(),
      clickOnCurrentAnchor: t.mock.fn(),
      getCurrentAnchorHref: t.mock.fn(),
      restartPtyProcess: t.mock.fn(),
    };
    element.terminal = { getSelection: t.mock.fn() };
    element.pty = { write: t.mock.fn() };
    tmpdir = await temp.mkdir();
  });

  afterEach(async () => await temp.cleanup());

  it("handles a previous active item that has no getPath() method", async (t) => {
    lumine.config.set("terminal.terminal.useProjectRootAsCwd", true);
    lumine.project.setPaths([tmpdir]);
    const getActivePaneItemResult = {};
    t.mock.method(lumine.workspace, "getActivePaneItem", () => getActivePaneItemResult);
    let newModel = new TerminalModel({ uri, terminals });
    await newModel.ready();
    assert.equal(newModel.cwd, tmpdir);
  });

  it("handles a previous active item whose getPath() method returns a directory", async (t) => {
    lumine.config.set("terminal.terminal.useProjectRootAsCwd", true);
    let someOtherTmpDir = await temp.mkdir();
    let previousActiveItem = { getPath: t.mock.fn() };
    lumine.project.setPaths([someOtherTmpDir, tmpdir]);
    const mockResult = tmpdir;
    previousActiveItem.getPath.mock.mockImplementation(() => mockResult);
    const getActivePaneItemResult2 = previousActiveItem;
    t.mock.method(lumine.workspace, "getActivePaneItem", () => getActivePaneItemResult2);
    let newModel = new TerminalModel({ uri, terminals });
    await newModel.ready();
    assert.equal(newModel.cwd, tmpdir);
  });

  it("handles a previous active item whose getPath() method returns a file", async (t) => {
    lumine.config.set("terminal.terminal.useProjectRootAsCwd", true);
    let someOtherTmpDir = await temp.mkdir();
    let previousActiveItem = { getPath: t.mock.fn() };
    lumine.project.setPaths([someOtherTmpDir, tmpdir]);
    const mockResult2 = `${tmpdir}${path.sep}foo.txt`;
    previousActiveItem.getPath.mock.mockImplementation(() => mockResult2);
    const getActivePaneItemResult3 = previousActiveItem;
    t.mock.method(lumine.workspace, "getActivePaneItem", () => getActivePaneItemResult3);
    let newModel = new TerminalModel({ uri, terminals });
    await newModel.ready();
    assert.equal(newModel.cwd, tmpdir);
  });

  it('handles a previous active item that has a "selectedPath" property that returns a directory', async (t) => {
    lumine.config.set("terminal.terminal.useProjectRootAsCwd", true);
    let someOtherTmpDir = await temp.mkdir();
    lumine.project.setPaths([someOtherTmpDir, tmpdir]);
    let previousActiveItem = {};
    previousActiveItem.selectedPath = tmpdir;
    const getActivePaneItemResult4 = previousActiveItem;
    t.mock.method(lumine.workspace, "getActivePaneItem", () => getActivePaneItemResult4);
    let newModel = new TerminalModel({ uri, terminals });
    await newModel.ready();
    assert.equal(newModel.cwd, tmpdir);
  });

  it('handles a previous active item that has a "selectedPath" property that returns a file', async (t) => {
    lumine.config.set("terminal.terminal.useProjectRootAsCwd", true);
    let someOtherTmpDir = await temp.mkdir();
    lumine.project.setPaths([someOtherTmpDir, tmpdir]);
    let previousActiveItem = {};
    previousActiveItem.selectedPath = `${tmpdir}${path.sep}foo.txt`;
    const getActivePaneItemResult5 = previousActiveItem;
    t.mock.method(lumine.workspace, "getActivePaneItem", () => getActivePaneItemResult5);
    let newModel = new TerminalModel({ uri, terminals });
    await newModel.ready();
    assert.equal(newModel.cwd, tmpdir);
  });

  it("handles a previous active item whose getPath() returns an invalid path", async (t) => {
    let dirPath = path.join(tmpdir, "dir");
    await fs.mkdir(dirPath);
    lumine.project.setPaths([dirPath]);
    let previousActiveItem = { getPath: t.mock.fn() };
    const mockResult3 = path.join(tmpdir, "non-existent-dir");
    previousActiveItem.getPath.mock.mockImplementation(() => mockResult3);
    const getActivePaneItemResult6 = previousActiveItem;
    t.mock.method(lumine.workspace, "getActivePaneItem", () => getActivePaneItemResult6);
    let newModel = new TerminalModel({ uri, terminals });
    await newModel.ready();
    assert.equal(newModel.cwd, dirPath);
  });

  it("handles a previous active item which exists in the project path and has getPath()", async (t) => {
    let previousActiveItem = { getPath: t.mock.fn() };
    previousActiveItem.getPath.mock.mockImplementation(() => "/some/dir/file");
    const getActivePaneItemResult7 = previousActiveItem;
    t.mock.method(lumine.workspace, "getActivePaneItem", () => getActivePaneItemResult7);
    const expected = ["/some/dir", null];
    const relativizePathResult = expected;
    t.mock.method(lumine.project, "relativizePath", () => relativizePathResult);
    const newModel = new TerminalModel({ uri, terminals });
    await newModel.ready();
    assert.equal(newModel.cwd, expected[0]);
  });

  it("handles a previous active item which exists in the project path and has selectedPath", async (t) => {
    let previousActiveItem = {};
    previousActiveItem.selectedPath = "/some/dir/file";
    const getActivePaneItemResult8 = previousActiveItem;
    t.mock.method(lumine.workspace, "getActivePaneItem", () => getActivePaneItemResult8);
    const expected = ["/some/dir", null];
    const relativizePathResult2 = expected;
    t.mock.method(lumine.project, "relativizePath", () => relativizePathResult2);
    const newModel = new TerminalModel({ uri, terminals });
    await newModel.ready();
    assert.equal(newModel.cwd, expected[0]);
  });

  it("handles being constructed with a target cwd", async () => {
    let expected = __dirname;
    let url = new URL(uri);
    url.searchParams.set("cwd", __filename);
    let newModel = new TerminalModel({ uri: url.href, terminals });
    await newModel.ready();
    assert.equal(newModel.cwd, expected);
  });

  it("serializes", () => {
    let specificUri = model.getURI();
    assert.deepEqual(model.serialize(), {
      deserializer: "TerminalModel",
      version: "1.0.0",
      uri: specificUri,
    });
  });

  it("allows every pane container with the center as its default", () => {
    assert.equal(model.getDefaultLocation(), "center");
    assert.deepEqual(model.getAllowedLocations(), ["center", "bottom", "left", "right"]);
  });

  describe("setCwd()", () => {
    it("publishes each changed URI before metadata and stops after disposal", () => {
      model.setCwd(undefined);
      const events = [];
      const subscription = model.onDidChangeURI(({ oldURI, newURI }) => {
        assert.equal(model.getURI(), newURI);
        events.push([oldURI, newURI]);
      });
      const metadata = model.onDidChangeMetadata(() => events.push("metadata"));
      model.setCwd(tmpdir);
      const directoryURI = model.getURI();
      model.setCwd(tmpdir);
      model.setCwd("relative");
      model.setCwd(undefined);
      subscription.dispose();
      metadata.dispose();
      model.setCwd(tmpdir);
      assert.deepEqual(events, [[uri, directoryURI], "metadata", [directoryURI, uri], "metadata"]);
    });

    it("retires the requested URI when initialization finds no working directory", async (t) => {
      const getInitialCwdResult = undefined;
      t.mock.method(TerminalModel.prototype, "getInitialCwd", async () => getInitialCwdResult);
      const requested = uri + "?profile=default&cwd=missing";
      const pending = new TerminalModel({ uri: requested, terminals });
      const changed = t.mock.fn();
      pending.onDidChangeURI(changed);
      try {
        await pending.ready();
        assert.equal(pending.cwd, undefined);
        assert.deepEqual(
          changed.mock.calls.map((call) => call.arguments),
          [
            [
              {
                oldURI: requested,
                newURI: uri + "?profile=default",
              },
            ],
          ],
        );
      } finally {
        pending.destroy();
      }
    });

    it("updates the live cwd and the serialized URI", () => {
      assert.equal(model.setCwd(tmpdir), true);
      assert.equal(model.cwd, tmpdir);
      assert.equal(new URL(model.getURI()).searchParams.get("cwd"), tmpdir);
      assert.equal(new URL(model.copy().getURI()).searchParams.get("cwd"), tmpdir);
    });

    it("rejects relative paths and deletes the URI parameter when cleared", () => {
      model.setCwd(tmpdir);
      assert.equal(model.setCwd("relative/path"), false);
      assert.equal(model.cwd, tmpdir);
      assert.equal(model.setCwd(undefined), true);
      assert.equal(model.cwd, undefined);
      assert.equal(new URL(model.getURI()).searchParams.has("cwd"), false);
    });
  });

  describe("destroy()", () => {
    it("destroys the element", () => {
      model.element = element;
      model.destroy();
      assert.ok(model.element.destroy.mock.callCount() > 0);
    });

    it("removes the terminal from the master set", () => {
      assert.equal(terminals.has(model), true);
      model.destroy();
      assert.equal(terminals.has(model), false);
    });
  });

  describe("getTitle()", () => {
    it("uses the standard title by default", () => {
      assert.equal(model.getTitle(), "Terminal");
    });
  });

  describe("getElement()", () => {
    it("returns the element", () => {
      let expected = { something: "something" };
      model.element = expected;
      assert.equal(model.getElement(), expected);
    });
  });

  describe("getLongTitle()", () => {
    it("returns the correct long title when the title is the default", () => {
      assert.equal(model.getLongTitle(), "Terminal");
    });

    it("returns the correct long title when the title has been customized", () => {
      model.title = "some new title";
      assert.equal(model.getLongTitle(), "Terminal (some new title)");
    });
  });

  describe("onDidChangeTitle()", () => {
    it("broadcasts title changes", (t) => {
      let spy = t.mock.fn();
      let disposable = model.onDidChangeTitle(spy);
      let expected = "new title";
      model.emitter.emit("did-change-title", expected);
      assert.ok(spy.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [expected])));
      disposable.dispose();
    });
  });

  describe("getIconName()", () => {
    it("shows the correct icon", () => {
      assert.equal(model.getIconName(), "terminal");
    });
  });

  describe("the path contract", () => {
    // `getPath` names the document an item displays, and everything reading it
    // treats the answer as one — the tab bar shows it on hover and colours the
    // tab by its git status. A terminal displays no document, so a terminal
    // opened from an editor's context menu claimed that editor's file as its
    // own, tooltip and orange tab included.
    it("implements no ::getPath", () => {
      assert.equal(model.getPath, undefined);
    });

    it("keeps its working directory to itself", async () => {
      let url = new URL(uri);
      url.searchParams.set("cwd", __filename);
      let newModel = new TerminalModel({ uri: url.href, terminals });
      await newModel.ready();

      assert.equal(newModel.cwd, __dirname);
      assert.equal(newModel.getPath, undefined);
    });
  });

  it("starts a terminal opened from a terminal in that terminal's directory", async (t) => {
    let previousActiveItem = new TerminalModel({ uri, terminals });
    await previousActiveItem.ready();
    previousActiveItem.cwd = tmpdir;
    const getActivePaneItemResult9 = previousActiveItem;
    t.mock.method(lumine.workspace, "getActivePaneItem", () => getActivePaneItemResult9);

    let newModel = new TerminalModel({ uri, terminals });
    await newModel.ready();

    assert.equal(newModel.cwd, tmpdir);
  });

  describe("the file-state contract", () => {
    // A terminal has nothing to save, so it opts out of the save-state API
    // entirely. `tabs` and core both feature-detect these, and a terminal that
    // reported itself modified was skipped by `tabs:close-saved-tabs`.
    it("implements neither ::getFileState nor ::onDidChangeFileState", () => {
      assert.equal(model.getFileState, undefined);
      assert.equal(model.onDidChangeFileState, undefined);
    });

    it("implements neither ::shouldPromptToSave nor ::save", () => {
      assert.equal(model.shouldPromptToSave, undefined);
      assert.equal(model.save, undefined);
    });
  });

  describe("handleNewData()", () => {
    it("functions as expected when the model initially has no pane set", (t) => {
      const mockResult4 = {};
      pane.getActiveItem.mock.mockImplementation(() => mockResult4);
      const paneForItemResult = pane;
      t.mock.method(lumine.workspace, "paneForItem", () => paneForItemResult);
      model.handleNewData();
      assert.ok(lumine.workspace.paneForItem.mock.callCount() > 0);
    });

    it("emits a title change only when the title actually changed", (t) => {
      model.pane = pane;
      model.title = "one";
      t.mock.method(model.emitter, "emit", () => {});
      model.handleNewData();
      model.handleNewData();
      assert.equal(
        model.emitter.emit.mock.calls.filter((call) => call.arguments[0] === "did-change-title")
          .length,
        1,
      );
    });

    it("never emits a file-state change, whether or not it is the active item", (t) => {
      const mockResult5 = {};
      pane.getActiveItem.mock.mockImplementation(() => mockResult5);
      model.pane = pane;
      t.mock.method(model.emitter, "emit", () => {});
      model.handleNewData();
      const mockResult6 = model;
      pane.getActiveItem.mock.mockImplementation(() => mockResult6);
      model.handleNewData();
      assert.ok(
        model.emitter.emit.mock.calls.filter(
          (call) => call.arguments[0] === "did-change-file-state",
        ).length === 0,
      );
    });
  });

  describe("getSessionId()", () => {
    it("returns a unique ID for the terminal", () => {
      assert.equal(model.getSessionId(), "some-session-id");
    });
  });

  describe("refitTerminal()", () => {
    it("should be able to refit the terminal even when an element has not been set", () => {
      model.refitTerminal();
    });

    it("should be able to refit the terminal with an element set", () => {
      model.element = element;
      model.refitTerminal();
      assert.ok(model.element.refitTerminal.mock.callCount() > 0);
    });
  });

  describe("focusTerminal()", () => {
    it("activates the pane item before focusing the terminal", async () => {
      const order = [];
      pane.activateItem.mock.mockImplementation(() => order.push("pane"));
      model.pane = pane;
      model.element = element;
      element.focusTerminal.mock.mockImplementation(() => order.push("terminal"));

      await model.focusTerminal();

      assert.deepEqual(order, ["pane", "terminal"]);
    });

    it("calls through to the element", () => {
      model.element = element;
      model.focusTerminal();
      assert.ok(model.element.focusTerminal.mock.callCount() > 0);
    });

    it("emits no file-state change", (t) => {
      model.element = element;
      t.mock.method(model.emitter, "emit", () => {});
      model.focusTerminal();
      assert.ok(
        model.emitter.emit.mock.calls.filter(
          (call) => call.arguments[0] === "did-change-file-state",
        ).length === 0,
      );
    });

    it("activates the pane item", () => {
      model.element = element;
      model.pane = pane;
      model.focusTerminal();
      assert.ok(
        model.pane.activateItem.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [model]),
        ),
      );
    });

    it('passes along the "double" parameter', () => {
      model.element = element;
      model.focusTerminal(true);
      assert.ok(
        model.element.focusTerminal.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [true]),
        ),
      );
    });
  });

  describe("exit()", () => {
    it("destroys the model", () => {
      model.pane = pane;
      model.exit();
      assert.deepEqual(model.pane.destroyItem.mock.calls[0].arguments, [model, true]);
    });
  });

  describe("restartPtyProcess()", () => {
    it("is a no-op with no element set", () => {
      model.restartPtyProcess();
      assert.equal(element.restartPtyProcess.mock.callCount(), 0);
    });

    it("works with an element set", () => {
      model.element = element;
      model.restartPtyProcess();
      assert.ok(element.restartPtyProcess.mock.callCount() > 0);
    });
  });

  describe("getSelection()", () => {
    it("gets text from the terminal", () => {
      model.element = element;
      model.getSelection();
      assert.ok(model.element.terminal.getSelection.mock.callCount() > 0);
    });
  });

  describe("run()", () => {
    it("runs a command", () => {
      model.element = element;
      let expectedText = "some text";
      model.run(expectedText);
      let args = model.element.pty.write.mock.calls[0].arguments;
      assert.deepEqual(args, [expectedText + (process.platform === "win32" ? "\r" : "\n")]);
    });
  });

  describe("paste()", () => {
    it("inserts text", () => {
      model.element = element;
      let expectedText = "some text";
      model.paste(expectedText);
      let args = model.element.pty.write.mock.calls[0].arguments;
      assert.deepEqual(args, [expectedText]);
    });
  });

  describe("setActive()", () => {
    it("manages the active terminal correctly", async () => {
      let activePane = lumine.workspace.getCenter().getActivePane();
      let newTerminals = new Set();
      let model1 = new TerminalModel({ uri, terminals: newTerminals });
      await model1.ready();
      activePane.addItem(model1);
      model1.moveToPane(activePane);

      let model2 = new TerminalModel({ uri, terminals: newTerminals });
      await model2.ready();
      activePane.addItem(model2);
      model2.moveToPane(activePane);

      assert.ok(model1.activeIndex === 0);
      assert.equal(model2.activeIndex, 1);

      model2.setActive();
      assert.equal(model1.activeIndex, 1);
      assert.ok(model2.activeIndex === 0);
    });
  });

  describe("moveToPane()", () => {
    it("opens the same view's tab in the center and separates it in every dock", () => {
      const view = document.createElement("div");
      model.setElement(view);
      assert.equal(view.classList.contains("tab-content-separated"), false);

      const containers = [
        lumine.workspace.getBottomDock(),
        lumine.workspace.getLeftDock(),
        lumine.workspace.getRightDock(),
      ];
      for (const dock of containers) {
        model.moveToPane(dock.getActivePane());
        assert.equal(model.getElement(), view);
        assert.equal(view.classList.contains("tab-content-separated"), true);

        model.moveToPane(lumine.workspace.getCenter().getActivePane());
        assert.equal(model.getElement(), view);
        assert.equal(view.classList.contains("tab-content-separated"), false);
      }
    });

    it("applies the current location when the view is created after the model is placed", () => {
      for (const [container, separated] of [
        [lumine.workspace.getCenter(), false],
        [lumine.workspace.getBottomDock(), true],
        [lumine.workspace.getLeftDock(), true],
        [lumine.workspace.getRightDock(), true],
      ]) {
        model.setElement(null);
        model.moveToPane(container.getActivePane());
        const view = document.createElement("div");
        model.setElement(view);
        assert.equal(view.classList.contains("tab-content-separated"), separated);
      }
    });

    it("(mock)", async () => {
      const expected = { getContainer: () => ({ getLocation: () => {} }) };
      model.moveToPane(expected);
      assert.equal(model.pane, expected);
      assert.equal(model.dock, undefined);
    });

    it("(center)", async () => {
      const activePane = lumine.workspace.getCenter().getActivePane();
      model.moveToPane(activePane);
      assert.equal(model.pane, activePane);
      assert.equal(model.dock, undefined);
    });

    it("(left)", async () => {
      const dock = lumine.workspace.getLeftDock();
      const activePane = dock.getActivePane();
      model.moveToPane(activePane);
      assert.equal(model.pane, activePane);
      assert.equal(model.dock, dock);
    });

    it("(right)", async () => {
      const dock = lumine.workspace.getRightDock();
      const activePane = dock.getActivePane();
      model.moveToPane(activePane);
      assert.equal(model.pane, activePane);
      assert.equal(model.dock, dock);
    });

    it("(bottom)", async () => {
      const dock = lumine.workspace.getBottomDock();
      const activePane = dock.getActivePane();
      model.moveToPane(activePane);
      assert.equal(model.pane, activePane);
      assert.equal(model.dock, dock);
    });
  });

  describe("isVisible()", () => {
    it("works within a pane", () => {
      let activePane = lumine.workspace.getCenter().getActivePane();
      model.moveToPane(activePane);
      assert.equal(model.isVisible(), false);
      activePane.setActiveItem(model);
      assert.equal(model.isVisible(), true);
    });

    it("works within a dock", () => {
      let dock = lumine.workspace.getBottomDock();
      let activePane = dock.getActivePane();
      model.moveToPane(activePane);
      activePane.setActiveItem(model);
      assert.equal(model.isVisible(), false);
      dock.show();
      assert.equal(model.isVisible(), true);
    });
  });

  describe("isActive()", () => {
    beforeEach(() => {
      lumine.config.set("terminal.behavior.activeTerminalLogic", "visible");
    });

    it("works when the terminal is visible and active", (t) => {
      model.activeIndex = 0;
      t.mock.method(model, "isVisible", () => true);
      assert.equal(model.isActive(), true);
    });

    it("works when the terminal is visible and not active", (t) => {
      model.activeIndex = 1;
      t.mock.method(model, "isVisible", () => true);
      assert.equal(model.isActive(), false);
    });

    it("works when the terminal is invisible and active", (t) => {
      model.activeIndex = 0;
      t.mock.method(model, "isVisible", () => false);
      assert.equal(model.isActive(), false);
    });

    it("works when the terminal is invisible and active (and we have opted into it via config)", (t) => {
      lumine.config.set("terminal.behavior.activeTerminalLogic", "all");
      model.activeIndex = 0;
      t.mock.method(model, "isVisible", () => false);
      assert.equal(model.isActive(), true);
    });
  });

  describe("TerminalModel.is()", () => {
    it("works when the item is a terminal model", () => {
      assert.equal(TerminalModel.is(model), true);
    });

    it("works when the item is not a terminal model", () => {
      let item = document.createElement("div");
      assert.equal(TerminalModel.is(item), false);
    });
  });

  describe("TerminalModel.recalculateActive()", () => {
    const createTerminals = (num = 1) => {
      const terminals = [];
      for (let i = 0; i < num; i++) {
        terminals.push({
          activeIndex: i,
          isVisible() {},
          emitter: {
            emit() {},
          },
          setIndex: function (newIndex) {
            this.activeIndex = newIndex;
            this.emitter.emit("did-change-title", this.title);
          },
          title: `title ${i}`,
        });
      }
      return terminals;
    };

    it("active first", () => {
      const terminals = createTerminals(2);
      TerminalModel.recalculateActive(new Set(terminals), terminals[1]);
      assert.equal(terminals[0].activeIndex, 1);
      assert.ok(terminals[1].activeIndex === 0);
    });

    it("visible before hidden", (t) => {
      const terminals = createTerminals(2);
      t.mock.method(terminals[1], "isVisible", () => true);
      TerminalModel.recalculateActive(new Set(terminals));
      assert.equal(terminals[0].activeIndex, 1);
      assert.ok(terminals[1].activeIndex === 0);
    });

    it("activeTerminalLogic = 'all'", (t) => {
      lumine.config.set("terminal.behavior.activeTerminalLogic", "all");
      const terminals = createTerminals(2);
      t.mock.method(terminals[0], "isVisible", () => false);
      t.mock.method(terminals[1], "isVisible", () => true);
      TerminalModel.recalculateActive(new Set(terminals));
      assert.ok(terminals[0].activeIndex === 0);
      assert.equal(terminals[1].activeIndex, 1);
    });

    it("lower active index first", () => {
      const terminals = createTerminals(2);
      terminals[0].setIndex(1);
      terminals[1].setIndex(0);
      TerminalModel.recalculateActive(new Set(terminals));
      assert.equal(terminals[0].activeIndex, 1);
      assert.ok(terminals[1].activeIndex === 0);
    });

    it("emits did-change-title", (t) => {
      const terminals = createTerminals(2);
      t.mock.method(terminals[0].emitter, "emit", () => {});
      t.mock.method(terminals[1].emitter, "emit", () => {});
      TerminalModel.recalculateActive(new Set(terminals));
      assert.ok(
        terminals[0].emitter.emit.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, ["did-change-title", "title 0"]),
        ),
      );
      assert.ok(
        terminals[1].emitter.emit.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, ["did-change-title", "title 1"]),
        ),
      );
    });
  });
});
