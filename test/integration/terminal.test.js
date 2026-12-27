const { describe, beforeEach, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
let Terminal = require("../../lib/terminal");
let Config = require("../../lib/config").Config;
let TerminalModel = require("../../lib/model").TerminalModel;
const { URL } = require("url");

const { activatePackage, stubPty, wait } = require("../helpers");

const DIV = document.createElement("div");

describe("Terminal", () => {
  beforeEach(async () => {
    document.getElementById("test-content").style.height = "150px";
    const packageInstance = await activatePackage();
    Terminal = packageInstance.mainModule;
    Config = require("../../lib/config").Config;
    TerminalModel = require("../../lib/model").TerminalModel;
    await lumine.updateProcessEnvAndTriggerHooks();
  });

  it("publishes its configuration schema from the manifest", () => {
    const { configSchema } = require("../../package.json");
    assert.equal(configSchema.behavior.properties.relaunchTerminalsOnStartup.default, true);
    assert.equal(Object.hasOwn(Terminal, "config"), false);
  });

  describe("package lifecycle", () => {
    it("does not read active-terminal configuration while the terminal set is empty", async (testContext) => {
      await lumine.packages.deactivatePackage("terminal");
      testContext.mock.method(lumine.config, "get");

      const packageInstance = await activatePackage();
      Terminal = packageInstance.mainModule;

      const readKeys = globalThis.callArgs(lumine.config.get).map(([key]) => key);
      assert.ok(!readKeys.includes("terminal.behavior.activeTerminalLogic"));
    });

    it("marks the module inactive during teardown", async () => {
      assert.equal(Terminal.activated, true);

      await lumine.packages.deactivatePackage("terminal");

      assert.equal(Terminal.activated, false);
    });
  });

  describe("open-external service", () => {
    let runtimeState, disposables;

    beforeEach(() => {
      runtimeState = require("../../lib/runtime-state");
      disposables = [];
    });

    afterEach(() => {
      for (const disposable of disposables) disposable.dispose();
    });

    it("consumes and releases the service through the manifest registration", (testContext) => {
      const service = { openExternal: testContext.mock.fn(), showInFolder: testContext.mock.fn() };
      const provider = lumine.packages.serviceHub.provide("open-external", { "1.0.0": service });
      disposables.push(provider);

      assert.equal(runtimeState.getOpenExternal(), service);

      provider.dispose();

      assert.equal(runtimeState.getOpenExternal(), null);
    });

    it("keeps the replacement service when an older provider is removed", (testContext) => {
      const first = { openExternal: testContext.mock.fn(), showInFolder: testContext.mock.fn() };
      const second = { openExternal: testContext.mock.fn(), showInFolder: testContext.mock.fn() };
      const firstEdge = Terminal.consumeOpenExternal(first);
      const secondEdge = Terminal.consumeOpenExternal(second);
      disposables.push(firstEdge, secondEdge);

      firstEdge.dispose();

      assert.equal(runtimeState.getOpenExternal(), second);

      secondEdge.dispose();

      assert.equal(runtimeState.getOpenExternal(), null);
    });

    it("drops the service reference when the package deactivates", async (testContext) => {
      const service = { openExternal: testContext.mock.fn(), showInFolder: testContext.mock.fn() };
      disposables.push(Terminal.consumeOpenExternal(service));

      await lumine.packages.deactivatePackage("terminal");

      assert.equal(runtimeState.getOpenExternal(), null);
    });
  });

  describe("unfocus()", () => {
    let workspaceElement;

    beforeEach(() => {
      workspaceElement = lumine.workspace.getElement();
      globalThis.attachToDOM(workspaceElement);
      Terminal.previousFocus = null;
    });

    it("restores the previously focused pane item", async (testContext) => {
      const editor = await lumine.workspace.open();
      const pane = lumine.workspace.paneForItem(editor);
      testContext.mock.method(pane, "activateItem");
      testContext.mock.method(pane, "activate");
      Terminal.previousFocus = { type: "item", item: editor };

      assert.equal(Terminal.unfocus(), true);

      globalThis.assertCalledWith(pane.activateItem, editor);
      assert.ok(pane.activate.mock.callCount() > 0);
    });

    it("restores a connected element", () => {
      const input = document.createElement("input");
      workspaceElement.appendChild(input);
      Terminal.previousFocus = { type: "element", element: input };

      assert.equal(Terminal.unfocus(), true);
      assert.equal(document.activeElement, input);
    });

    it("falls back to the workspace when the previous element disconnected", (testContext) => {
      const input = document.createElement("input");
      workspaceElement.appendChild(input);
      Terminal.previousFocus = { type: "element", element: input };
      input.remove();
      testContext.mock.method(workspaceElement, "focus");

      assert.equal(Terminal.unfocus(), false);
      assert.ok(workspaceElement.focus.mock.callCount() > 0);
    });

    it("ignores focus inside a terminal", () => {
      const terminal = document.createElement("terminal-view");
      const input = document.createElement("input");
      terminal.appendChild(input);
      assert.equal(Terminal.describeFocus(input), null);
    });

    it("does not overwrite history when a terminal's pane root receives focus", () => {
      const model = new TerminalModel({
        uri: Terminal.generateUri(),
        terminals: Terminal.terminals,
      });
      const pane = document.createElement("lumine-pane");
      pane.getModel = () => ({ getActiveItem: () => model });
      const target = document.createElement("div");
      pane.appendChild(target);
      assert.equal(Terminal.describeFocus(target), null);
      model.destroy();
    });

    it("describes focus inside a pane without materializing unrelated views", async () => {
      const editor = await lumine.workspace.open();
      const input = editor.getElement().querySelector("input") ?? editor.getElement();
      assert.deepEqual(Terminal.describeFocus(input), { type: "item", item: editor });
    });

    it("moves focus out of a live terminal when no history exists", async (t) => {
      // Stub the PTY so this focus test doesn't wait on a real node-pty worker.
      stubPty(t.mock);
      let model = await Terminal.openInCenterOrDock(lumine.workspace);
      await model.ready();
      await model.element.createTerminal();
      // Give the terminal time to start up.
      await wait(500);
      assert.deepEqual(model.element.contains(document.activeElement), true);
      Terminal.previousFocus = null;
      Terminal.unfocus();
      assert.deepEqual(model.element.contains(document.activeElement), false);
      model.destroy();
    });
  });

  describe("terminal:open", () => {
    let workspaceElement;

    beforeEach((testContext) => {
      workspaceElement = lumine.views.getView(lumine.workspace);
      globalThis.attachToDOM(workspaceElement);
      testContext.mock.method(lumine.workspace, "open", () => {});
    });

    function openedCwd() {
      const [uri] = lumine.workspace.open.mock.calls.at(-1).arguments;
      return new URL(uri).searchParams.get("cwd");
    }

    it("opens for the editor that dispatched it", (testContext) => {
      const editor = lumine.workspace.buildTextEditor({ autoHeight: false });
      lumine.workspace.getActivePane().addItem(editor);
      const getPathResult = __filename;
      testContext.mock.method(editor, "getPath", () => getPathResult);

      lumine.commands.dispatch(editor.getElement(), "terminal:open");

      assert.equal(openedCwd(), __filename);
    });

    it("opens for the tree view's last selection", () => {
      const treeView = document.createElement("div");
      treeView.classList.add("tree-view");
      workspaceElement.appendChild(treeView);
      const provider = lumine.packages.serviceHub.provide("tree-view.selection", "1.0.0", {
        getEntryForTarget: () => null,
        getSelectionSnapshot: () => ({ paths: [__filename] }),
      });

      try {
        lumine.commands.dispatch(treeView, "terminal:open");

        assert.equal(openedCwd(), __filename);
        assert.equal(lumine.workspace.open.mock.calls.at(-1).arguments[1].location, "center");
      } finally {
        provider.dispose();
      }
    });
  });

  describe("clipboard keybindings", () => {
    const platformClasses = ["platform-darwin", "platform-win32", "platform-linux"];
    let originalClasses;
    let target;

    beforeEach(() => {
      originalClasses = new Set(
        platformClasses.filter((name) => document.body.classList.contains(name)),
      );
      for (const name of platformClasses) document.body.classList.remove(name);
      target = document.createElement("terminal-view");
      document.body.appendChild(target);
    });

    afterEach(() => {
      target.remove();
      for (const name of platformClasses) {
        document.body.classList.toggle(name, originalClasses.has(name));
      }
    });

    function ownKeystrokes(command) {
      return lumine.keymaps
        .findKeyBindings({ target, command })
        .filter((binding) => binding.source.includes("terminal"))
        .map((binding) => binding.keystrokes.toLowerCase());
    }

    for (const platform of ["win32", "linux"]) {
      it(`binds copy and paste conventionally on ${platform}`, () => {
        document.body.classList.add(`platform-${platform}`);
        assert.ok(ownKeystrokes("core:copy").includes("ctrl-shift-c"));
        assert.ok(ownKeystrokes("core:paste").includes("ctrl-shift-v"));
      });
    }

    it("does not add the terminal clipboard bindings on macOS", () => {
      document.body.classList.add("platform-darwin");
      assert.ok(!ownKeystrokes("core:copy").includes("ctrl-shift-c"));
      assert.ok(!ownKeystrokes("core:paste").includes("ctrl-shift-v"));
    });
  });

  describe("runCommands()", () => {
    let activeTerminal, newTerminal, commands;
    beforeEach((testContext) => {
      activeTerminal = {
        element: {
          ready: () => Promise.resolve(),
        },
        run: testContext.mock.fn(),
      };
      commands = ["command 1", "command 2"];
      newTerminal = {
        element: {
          ready: () => Promise.resolve(),
        },
        run: testContext.mock.fn(),
      };
      const getActiveTerminalResult = activeTerminal;
      testContext.mock.method(Terminal, "getActiveTerminal", () => getActiveTerminalResult);
      const openResult = newTerminal;
      testContext.mock.method(Terminal, "open", () => openResult);
      const canRunCommandsResult = Promise.resolve(true);
      testContext.mock.method(Terminal, "canRunCommands", () => canRunCommandsResult);
    });

    it("runs commands in a new terminal if configured to do so", async () => {
      lumine.config.set("terminal.behavior.runInActive", false);
      await Terminal.runCommands(commands);
      assert.equal(Terminal.getActiveTerminal.mock.callCount(), 0);
      globalThis.assertCalledWith(newTerminal.run, "command 1");
      globalThis.assertCalledWith(newTerminal.run, "command 2");
    });

    it("runs commands in the active terminal if configured to do so", async () => {
      lumine.config.set("terminal.behavior.runInActive", true);
      await Terminal.runCommands(commands);
      assert.equal(Terminal.open.mock.callCount(), 0);
      globalThis.assertCalledWith(activeTerminal.run, "command 1");
      globalThis.assertCalledWith(activeTerminal.run, "command 2");
    });

    it("creates a new terminal if need be, even if configured to reuse terminals", async () => {
      Terminal.getActiveTerminal.mock.mockImplementation(() => undefined);
      lumine.config.set("terminal.behavior.runInActive", true);
      await Terminal.runCommands(commands);

      assert.ok(Terminal.getActiveTerminal.mock.callCount() > 0);
      globalThis.assertCalledWith(newTerminal.run, "command 1");
      globalThis.assertCalledWith(newTerminal.run, "command 2");
    });
  });

  describe("terminal proxy methods", () => {
    let activeTerminal;
    beforeEach((testContext) => {
      activeTerminal = {
        element: {
          ready: () => Promise.resolve(),
        },
        exit: testContext.mock.fn(),
        restartPtyProcess: testContext.mock.fn(),
        getSelection: testContext.mock.fn(() => "copied"),
        paste: testContext.mock.fn(),
        cwd: "some-working-directory",
        clear: testContext.mock.fn(),
      };
      const getActiveTerminalResult2 = activeTerminal;
      testContext.mock.method(Terminal, "getActiveTerminal", () => getActiveTerminalResult2);
    });

    describe("close()", () => {
      it("closes the active terminal", async () => {
        await Terminal.close();
        assert.ok(activeTerminal.exit.mock.callCount() > 0);
      });

      it("closes the terminal that dispatched the local command", async (testContext) => {
        const targetedTerminal = { exit: testContext.mock.fn() };
        const element = document.createElement("terminal-view");
        const child = document.createElement("div");
        element.getModel = () => targetedTerminal;
        element.appendChild(child);
        document.body.appendChild(element);

        await lumine.commands.dispatch(child, "terminal:close");

        assert.ok(targetedTerminal.exit.mock.callCount() > 0);
        assert.equal(activeTerminal.exit.mock.callCount(), 0);
        element.remove();
      });
    });

    describe("restart()", () => {
      it("restarts the terminal", async () => {
        await Terminal.restart();
        assert.ok(activeTerminal.restartPtyProcess.mock.callCount() > 0);
      });
    });

    describe("copy()", () => {
      it("copies text from the active terminal", async (testContext) => {
        testContext.mock.method(lumine.clipboard, "write", () => {});
        await Terminal.copy();
        globalThis.assertCalledWith(lumine.clipboard.write, "copied");
      });
    });

    describe("paste()", () => {
      it("pastes text into the active terminal", async (testContext) => {
        const readResult = Promise.resolve("copied");
        testContext.mock.method(lumine.clipboard, "read", () => readResult);
        testContext.mock.method(lumine.pasteProviders, "handlePaste", () => {});
        await Terminal.paste();
        globalThis.assertCalledWith(activeTerminal.paste, "copied");
        // Text is the terminal's own business; the providers exist for what it
        // cannot write to a pty itself.
        assert.equal(lumine.pasteProviders.handlePaste.mock.callCount(), 0);
      });

      it("offers the paste to the providers when the clipboard holds no text", async (testContext) => {
        testContext.mock.method(lumine.clipboard, "read", () => "");
        testContext.mock.method(lumine.pasteProviders, "handlePaste", () => true);

        await Terminal.paste();

        let [context] = lumine.pasteProviders.handlePaste.mock.calls[0].arguments;
        assert.equal(context.target.type, "terminal");
        assert.equal(context.target.model, activeTerminal);
        assert.equal(context.target.path, "some-working-directory");
        assert.equal(activeTerminal.paste.mock.callCount(), 0);
      });

      it("warns when an image on the clipboard goes unclaimed", async (testContext) => {
        const readResult2 = Promise.resolve("");
        testContext.mock.method(lumine.clipboard, "read", () => readResult2);
        const readImageResult = Promise.resolve({ isEmpty: () => false });
        testContext.mock.method(lumine.clipboard, "readImage", () => readImageResult);
        const handlePasteResult = Promise.resolve(false);
        testContext.mock.method(lumine.pasteProviders, "handlePaste", () => handlePasteResult);
        testContext.mock.method(lumine.notifications, "addWarning", () => {});

        await Terminal.paste();

        assert.ok(lumine.notifications.addWarning.mock.callCount() > 0);
      });

      it("stays silent when the clipboard is simply empty", async (testContext) => {
        testContext.mock.method(lumine.clipboard, "read", () => "");
        const readImageResult2 = { isEmpty: () => true };
        testContext.mock.method(lumine.clipboard, "readImage", () => readImageResult2);
        testContext.mock.method(lumine.pasteProviders, "handlePaste", () => false);
        testContext.mock.method(lumine.notifications, "addWarning", () => {});

        await Terminal.paste();

        assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
        assert.equal(activeTerminal.paste.mock.callCount(), 0);
      });
    });

    describe("clear()", () => {
      it("clears the active terminal", async () => {
        await Terminal.clear();
        assert.ok(activeTerminal.clear.mock.callCount() > 0);
      });
    });
  });

  describe("theme changes", () => {
    it("re-reads its colors when a theme restyles without swapping stylesheets", async (testContext) => {
      testContext.mock.method(Terminal, "updateTheme", () => {});

      // What a theme variant switch looks like: no style sheet is added or
      // removed and the active themes do not change, so this notification is
      // the terminal's only cue that the palette moved.
      await lumine.themes.updateAppearance(() => {});
      // The update is coalesced onto a microtask so it lands in the same task,
      // and so within the cross-fade.
      await null;

      assert.ok(Terminal.updateTheme.mock.callCount() > 0);
    });
  });

  describe("open()", () => {
    let uri;
    beforeEach((testContext) => {
      uri = Terminal.generateUri();
      testContext.mock.method(lumine.workspace, "open", () => {});
    });

    it("handles a simple case", async () => {
      await Terminal.open(uri);
      globalThis.assertCalledWith(lumine.workspace.open, uri, { location: "center" });
    });

    it("specifies a cwd if a target is given", async (testContext) => {
      let testPath = `/test/path`;
      const getPathResult2 = testPath;
      testContext.mock.method(Terminal, "getPath", () => getPathResult2);
      // `cwd` is appended to the URL, but only if the target is an element.
      // TODO: Does what I just said make any sense?
      await Terminal.open(uri, { target: DIV });

      let url = new URL(lumine.workspace.open.mock.calls[0].arguments[0]);
      assert.equal(url.searchParams.get("cwd"), testPath);
    });

    it("leaves the caller's options object untouched", async () => {
      let options = {};
      await Terminal.open(uri, options);
      assert.deepEqual(options, {});
      assert.equal(lumine.workspace.open.mock.calls[0].arguments[1].location, "center");
    });
  });

  describe("addDefaultPosition()", () => {
    it("returns a copy rather than mutating its argument", () => {
      lumine.config.set("terminal.behavior.defaultContainer", "Split Down");
      let options = {};
      let result = Terminal.addDefaultPosition(options);
      assert.notEqual(result, options);
      assert.equal(result.split, "down");
      assert.deepEqual(options, {});
    });
  });

  describe("getPath()", () => {
    let treeView, clicked, selection, provider;

    beforeEach((testContext) => {
      treeView = document.createElement("div");
      treeView.classList.add("tree-view");
      clicked = document.createElement("span");
      treeView.appendChild(clicked);
      selection = {
        getEntryForTarget: testContext.mock.fn(),
        getSelectionSnapshot: testContext.mock.fn(),
      };
      selection.getEntryForTarget.mock.mockImplementation(() => null);
      const mockResult = {
        paths: ["/project/first.js", "/project/focused.js"],
        primary: { path: "/project/focused.js" },
      };
      selection.getSelectionSnapshot.mock.mockImplementation(() => mockResult);
      provider = lumine.packages.serviceHub.provide("tree-view.selection", "1.0.0", selection);
    });

    afterEach(() => provider.dispose());

    it("reads the clicked tree-view entry rather than the selection", () => {
      const mockResult2 = { path: "/project/src/main.js", kind: "file" };
      selection.getEntryForTarget.mock.mockImplementation(() => mockResult2);

      assert.equal(Terminal.getPath(clicked), "/project/src/main.js");
      assert.deepEqual(globalThis.callArgs(selection.getEntryForTarget), [[clicked]]);
      assert.equal(selection.getSelectionSnapshot.mock.callCount(), 0);
    });

    it("uses the first selected path in tree order when the click missed every row", () => {
      assert.equal(Terminal.getPath(clicked), "/project/first.js");
      assert.equal(Terminal.getPath(document.createElement("span")), null);
      assert.equal(selection.getSelectionSnapshot.mock.callCount(), 1);
    });

    it("does not substitute the selection for a synthetic root", () => {
      const mockResult3 = { path: null, kind: "synthetic-root" };
      selection.getEntryForTarget.mock.mockImplementation(() => mockResult3);

      assert.equal(Terminal.getPath(clicked), null);
      assert.equal(selection.getSelectionSnapshot.mock.callCount(), 0);
    });

    it("releases the tree selection when its provider disappears", () => {
      provider.dispose();

      assert.equal(Terminal.getPath(clicked), null);
      assert.equal(selection.getEntryForTarget.mock.callCount(), 0);
      assert.equal(selection.getSelectionSnapshot.mock.callCount(), 0);
    });

    it("resolves the target from a surviving tree service during withdrawal", () => {
      const hub = new lumine.packages.serviceHub.constructor();
      const next = { getEntryForTarget: () => ({ path: "/retired" }) };
      let duringCleanup;
      try {
        hub.consume("tree-view.selection", "^1", () => ({
          dispose() {
            duringCleanup = Terminal.getPath(clicked);
          },
        }));
        hub.consume("tree-view.selection", "^1", Terminal.consumeTreeViewSelection.bind(Terminal));
        const latest = hub.provide("tree-view.selection", "1.0.0", next);
        assert.equal(Terminal.getPath(clicked), "/retired");
        latest.dispose();
        assert.equal(duringCleanup, "/project/first.js");
      } finally {
        hub.clear();
      }
    });

    it("does not accept a new target via a callback from a retired activation", async () => {
      const consume = Terminal.consumeTreeViewSelection.bind(Terminal);
      const old = consume({ getEntryForTarget: () => ({ path: "/old" }) });
      await lumine.packages.deactivatePackage("terminal");
      Terminal = (await activatePackage()).mainModule;
      const late = consume({ getEntryForTarget: () => ({ path: "/late" }) });
      try {
        old.dispose();
        assert.equal(Terminal.getPath(clicked), "/project/first.js");
      } finally {
        late.dispose();
      }
    });

    it("reads a snapshot from older providers without a target lookup", () => {
      const older = lumine.packages.serviceHub.provide("tree-view.selection", "1.0.0", {
        getSelectionSnapshot: () => ({ paths: ["/project/older.js"] }),
      });
      try {
        assert.equal(Terminal.getPath(clicked), "/project/older.js");
      } finally {
        older.dispose();
      }
    });

    it("reads the path of the pane item represented by a clicked control", async () => {
      const workspace = lumine.workspace;
      const item = await workspace.open(__filename, { opener: "text-editor" });
      const activeItem = await workspace.open();
      const control = document.createElement("div");
      const label = control.appendChild(document.createElement("span"));
      const registration = workspace.addPaneItemTarget(control, item);
      try {
        assert.equal(workspace.getActivePaneItem(), activeItem);
        assert.equal(Terminal.getPath(label), item.getPath());
      } finally {
        registration.dispose();
      }

      assert.equal(Terminal.getPath(label), null);
    });

    it("falls back to the first project path when given no target", (testContext) => {
      const getPathsResult = ["/project"];
      testContext.mock.method(lumine.project, "getPaths", () => getPathsResult);
      assert.equal(Terminal.getPath(null), "/project");
    });
  });

  describe("the context menu", () => {
    let treeView, list, entry;

    beforeEach(() => {
      treeView = document.createElement("div");
      treeView.classList.add("tree-view");
      list = document.createElement("ol");
      list.classList.add("tree-view-root", "full-menu", "list-tree");
      treeView.appendChild(list);
      entry = document.createElement("li");
      entry.classList.add("tree-view-row", "entry", "file");
      list.appendChild(entry);
    });

    function offersTerminalItems(element) {
      return lumine.contextMenu
        .templateForElement(element)
        .some((item) => item.label === "Terminal");
    }

    function commandsIn(items) {
      return items.flatMap((item) =>
        item.submenu ? commandsIn(item.submenu) : item.command ? [item.command] : [],
      );
    }

    it("offers its items on a tree-view entry", () => {
      assert.equal(offersTerminalItems(entry), true);
    });

    it("shows the destinations flat and separates their groups", () => {
      let terminal = lumine.contextMenu
        .templateForElement(entry)
        .find((item) => item.label === "Terminal");
      assert.deepEqual(
        terminal.submenu.map((item) => item.label ?? item.type),
        [
          "New Terminal",
          "New Terminal in Editor Area",
          "separator",
          "Split Up",
          "Split Down",
          "Split Left",
          "Split Right",
          "separator",
          "New Terminal in Bottom Dock",
          "New Terminal in Left Dock",
          "New Terminal in Right Dock",
        ],
      );
    });

    // Everything here acts on whatever was right-clicked. A command that
    // ignores the click — focusing the active terminal, closing every terminal
    // — reads as if it applied to the entry under the cursor, and belongs in
    // `Packages > Terminal` instead. `terminal:open` is shared with the keymap;
    // every other command is private to the context menu.
    it("offers only commands that act on what was clicked", () => {
      let terminal = lumine.contextMenu
        .templateForElement(entry)
        .find((item) => item.label === "Terminal");
      let commands = commandsIn(terminal.submenu);
      assert.ok(commands.includes("terminal:open"));
      assert.equal(
        commands.every(
          (command) => command === "terminal:open" || command.endsWith("-context-menu"),
        ),
        true,
      );
    });

    // The whole point of scoping to an entry: the tree view is a container, and
    // every click inside it walks past the container on its way up.
    it("offers nothing on the empty area of the tree view", () => {
      assert.equal(offersTerminalItems(list), false);
      assert.equal(offersTerminalItems(treeView), false);
    });

    it("offers nothing on a special-root section header", () => {
      let specialRoot = document.createElement("li");
      specialRoot.classList.add("tree-view-row", "entry", "directory", "tree-view-special-root");
      list.appendChild(specialRoot);
      assert.equal(offersTerminalItems(specialRoot), false);
    });

    it("offers nothing while several entries are selected", () => {
      list.classList.remove("full-menu");
      list.classList.add("multi-select");
      assert.equal(offersTerminalItems(entry), false);
    });

    it("offers its items on the active tab of a pane whose item has a path", () => {
      // Never attached: `lumine-pane`'s `connectedCallback` wants a model.
      let pane = document.createElement("lumine-pane");
      pane.dataset.activeItemPath = "/project/src/main.js";
      let tabBar = document.createElement("ul");
      tabBar.classList.add("tab-bar");
      pane.appendChild(tabBar);
      let tab = document.createElement("li");
      tab.classList.add("tab", "active");
      tabBar.appendChild(tab);

      assert.equal(offersTerminalItems(tab), true);
      // The blank strip past the last tab names no file at all.
      assert.equal(offersTerminalItems(tabBar), false);
    });
  });

  describe("the context-menu commands", () => {
    const ENTRY_PATH = "/project/src/main.js";
    let entry, provider;

    beforeEach((testContext) => {
      testContext.mock.method(Terminal, "open", () => {});
      testContext.mock.method(lumine.workspace, "showDockItem", () => {});

      let treeView = document.createElement("div");
      treeView.classList.add("tree-view");
      let list = document.createElement("ol");
      list.classList.add("tree-view-root", "full-menu", "list-tree");
      treeView.appendChild(list);
      entry = document.createElement("li");
      entry.classList.add("tree-view-row", "entry", "file");
      list.appendChild(entry);
      provider = lumine.packages.serviceHub.provide("tree-view.selection", "1.0.0", {
        getEntryForTarget: (target) =>
          target === entry ? { path: ENTRY_PATH, kind: "file" } : null,
        getSelectionSnapshot: () => ({ paths: [] }),
      });
      let workspaceElement = lumine.views.getView(lumine.workspace);
      globalThis.attachToDOM(workspaceElement);
      workspaceElement.appendChild(treeView);
    });

    afterEach(() => provider.dispose());

    function lastOpen() {
      let uri, options;
      if (lumine.workspace.showDockItem.mock.callCount() > 0) {
        let item;
        [item, options] = lumine.workspace.showDockItem.mock.calls.at(-1).arguments;
        uri = item.getURI();
      } else {
        [uri, options] = Terminal.open.mock.calls.at(-1).arguments;
      }
      return { cwd: new URL(uri).searchParams.get("cwd"), options };
    }

    // Every one of these must honor the entry that was clicked. The global
    // `terminal:open` shares the context menu with destination-specific private
    // commands, and all of them resolve the same entry.
    for (let command of [
      "terminal:open",
      "terminal:open-center-context-menu",
      "terminal:open-split-up-context-menu",
      "terminal:open-split-down-context-menu",
      "terminal:open-split-left-context-menu",
      "terminal:open-split-right-context-menu",
      "terminal:open-split-bottom-dock-context-menu",
      "terminal:open-split-left-dock-context-menu",
      "terminal:open-split-right-dock-context-menu",
    ]) {
      it(`opens \`${command}\` in the clicked entry's directory`, () => {
        lumine.commands.dispatch(entry, command);
        assert.equal(lastOpen().cwd, ENTRY_PATH);
      });
    }

    // The tree view is itself a dock item, so without this the terminal would
    // be split into the sidebar beside the tree.
    it("opens into the workspace center rather than the tree view's dock", () => {
      lumine.commands.dispatch(entry, "terminal:open");
      assert.equal(lastOpen().options.location, "center");
    });

    // `lumine.workspace.getPaneContainers()` is heterogeneous: the docks are
    // `Dock`s and answer `getElement()`, the center is a `WorkspaceCenter` and
    // does not — and it comes first, so asking the list for an element threw
    // on every dispatch that was not from the tree view.
    describe("dispatched from an editor", () => {
      let editor;

      beforeEach(async () => {
        globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
        editor = await lumine.workspace.open();
      });

      it("opens in the center for an editor in the workspace center", () => {
        lumine.commands.dispatch(editor.getElement(), "terminal:open");
        assert.equal(lastOpen().options.location, "center");
      });

      it("opens in the dock holding the editor it was dispatched from", async () => {
        let dock = lumine.workspace.getBottomDock();
        editor.getAllowedLocations = () => ["center", "bottom"];
        await lumine.workspace.movePaneItem(editor, { targetPane: dock.getActivePane() });
        dock.show();

        lumine.commands.dispatch(editor.getElement(), "terminal:open");
        assert.equal(lastOpen().options.location, "bottom");
      });
    });
  });

  describe("deserializeTerminalModel()", () => {
    let serialized;
    beforeEach(() => {
      serialized = { uri: Terminal.generateUri() };
    });

    it("restores the terminal when the setting is on", () => {
      Config.set("behavior.relaunchTerminalsOnStartup", true);
      let model = Terminal.deserializeTerminalModel(serialized);
      assert.equal(model.sessionId, new URL(serialized.uri).host);
      assert.equal(Terminal.terminals.has(model), true);
      model.destroy();
    });

    it("restores nothing when the setting is off", () => {
      Config.set("behavior.relaunchTerminalsOnStartup", false);
      assert.equal(Terminal.deserializeTerminalModel(serialized), undefined);
    });
  });
});
