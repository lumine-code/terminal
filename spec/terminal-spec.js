let Terminal = require("../lib/terminal");
let Config = require("../lib/config").Config;
let TerminalModel = require("../lib/model").TerminalModel;
const { URL } = require("url");

const { activatePackage, stubPty, wait } = require("./helpers");

const DIV = document.createElement("div");

describe("Terminal", () => {
  beforeEach(async () => {
    jasmine.useRealClock();
    document.getElementById("jasmine-content").style.height = "150px";
    const packageInstance = await activatePackage();
    Terminal = packageInstance.mainModule;
    Config = require("../lib/config").Config;
    TerminalModel = require("../lib/model").TerminalModel;
    await lumine.updateProcessEnvAndTriggerHooks();
  });

  it("publishes its configuration schema from the manifest", () => {
    const { configSchema } = require("../package.json");
    expect(configSchema.behavior.properties.relaunchTerminalsOnStartup.default).toBe(true);
    expect(Object.hasOwn(Terminal, "config")).toBe(false);
  });

  describe("package lifecycle", () => {
    it("does not read active-terminal configuration while the terminal set is empty", async () => {
      await lumine.packages.deactivatePackage("terminal");
      spyOn(lumine.config, "get").and.callThrough();

      const packageInstance = await activatePackage();
      Terminal = packageInstance.mainModule;

      const readKeys = lumine.config.get.calls.allArgs().map(([key]) => key);
      expect(readKeys).not.toContain("terminal.behavior.activeTerminalLogic");
    });

    it("marks the module inactive during teardown", async () => {
      expect(Terminal.activated).toBe(true);

      await lumine.packages.deactivatePackage("terminal");

      expect(Terminal.activated).toBe(false);
    });
  });

  describe("open-external service", () => {
    let runtimeState, disposables;

    beforeEach(() => {
      runtimeState = require("../lib/runtime-state");
      disposables = [];
    });

    afterEach(() => {
      for (const disposable of disposables) disposable.dispose();
    });

    it("consumes and releases the service through the manifest registration", () => {
      const service = jasmine.createSpyObj("open-external", ["openExternal", "showInFolder"]);
      const provider = lumine.packages.serviceHub.provide("open-external", { "1.0.0": service });
      disposables.push(provider);

      expect(runtimeState.getOpenExternal()).toBe(service);

      provider.dispose();

      expect(runtimeState.getOpenExternal()).toBeNull();
    });

    it("keeps the replacement service when an older provider is removed", () => {
      const first = jasmine.createSpyObj("first", ["openExternal", "showInFolder"]);
      const second = jasmine.createSpyObj("second", ["openExternal", "showInFolder"]);
      const firstEdge = Terminal.consumeOpenExternal(first);
      const secondEdge = Terminal.consumeOpenExternal(second);
      disposables.push(firstEdge, secondEdge);

      firstEdge.dispose();

      expect(runtimeState.getOpenExternal()).toBe(second);

      secondEdge.dispose();

      expect(runtimeState.getOpenExternal()).toBeNull();
    });

    it("drops the service reference when the package deactivates", async () => {
      const service = jasmine.createSpyObj("open-external", ["openExternal", "showInFolder"]);
      disposables.push(Terminal.consumeOpenExternal(service));

      await lumine.packages.deactivatePackage("terminal");

      expect(runtimeState.getOpenExternal()).toBeNull();
    });
  });

  describe("unfocus()", () => {
    let workspaceElement;

    beforeEach(() => {
      workspaceElement = lumine.workspace.getElement();
      jasmine.attachToDOM(workspaceElement);
      Terminal.previousFocus = null;
    });

    it("restores the previously focused pane item", async () => {
      const editor = await lumine.workspace.open();
      const pane = lumine.workspace.paneForItem(editor);
      spyOn(pane, "activateItem").and.callThrough();
      spyOn(pane, "activate").and.callThrough();
      Terminal.previousFocus = { type: "item", item: editor };

      expect(Terminal.unfocus()).toBe(true);

      expect(pane.activateItem).toHaveBeenCalledWith(editor);
      expect(pane.activate).toHaveBeenCalled();
    });

    it("restores a connected element", () => {
      const input = document.createElement("input");
      workspaceElement.appendChild(input);
      Terminal.previousFocus = { type: "element", element: input };

      expect(Terminal.unfocus()).toBe(true);
      expect(document.activeElement).toBe(input);
    });

    it("falls back to the workspace when the previous element disconnected", () => {
      const input = document.createElement("input");
      workspaceElement.appendChild(input);
      Terminal.previousFocus = { type: "element", element: input };
      input.remove();
      spyOn(workspaceElement, "focus").and.callThrough();

      expect(Terminal.unfocus()).toBe(false);
      expect(workspaceElement.focus).toHaveBeenCalled();
    });

    it("ignores focus inside a terminal", () => {
      const terminal = document.createElement("terminal-view");
      const input = document.createElement("input");
      terminal.appendChild(input);
      expect(Terminal.describeFocus(input)).toBeNull();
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
      expect(Terminal.describeFocus(target)).toBeNull();
      model.destroy();
    });

    it("describes focus inside a pane without materializing unrelated views", async () => {
      const editor = await lumine.workspace.open();
      const input = editor.getElement().querySelector("input") ?? editor.getElement();
      expect(Terminal.describeFocus(input)).toEqual({ type: "item", item: editor });
    });

    it("moves focus out of a live terminal when no history exists", async () => {
      // Stub the PTY so this focus test doesn't wait on a real node-pty worker.
      stubPty();
      let model = await Terminal.openInCenterOrDock(lumine.workspace);
      await model.ready();
      await model.element.createTerminal();
      // Give the terminal time to start up.
      await wait(500);
      expect(model.element.contains(document.activeElement)).toEqual(true);
      Terminal.previousFocus = null;
      Terminal.unfocus();
      expect(model.element.contains(document.activeElement)).toEqual(false);
      model.destroy();
    });
  });

  describe("terminal:open", () => {
    let workspaceElement;

    beforeEach(() => {
      workspaceElement = lumine.views.getView(lumine.workspace);
      jasmine.attachToDOM(workspaceElement);
      spyOn(lumine.workspace, "open");
    });

    function openedCwd() {
      const [uri] = lumine.workspace.open.calls.mostRecent().args;
      return new URL(uri).searchParams.get("cwd");
    }

    it("opens for the editor that dispatched it", () => {
      const editor = lumine.workspace.buildTextEditor({ autoHeight: false });
      lumine.workspace.getActivePane().addItem(editor);
      spyOn(editor, "getPath").and.returnValue(__filename);

      lumine.commands.dispatch(editor.getElement(), "terminal:open");

      expect(openedCwd()).toBe(__filename);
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

        expect(openedCwd()).toBe(__filename);
        expect(lumine.workspace.open.calls.mostRecent().args[1].location).toBe("center");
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
        expect(ownKeystrokes("core:copy")).toContain("ctrl-shift-c");
        expect(ownKeystrokes("core:paste")).toContain("ctrl-shift-v");
      });
    }

    it("does not add the terminal clipboard bindings on macOS", () => {
      document.body.classList.add("platform-darwin");
      expect(ownKeystrokes("core:copy")).not.toContain("ctrl-shift-c");
      expect(ownKeystrokes("core:paste")).not.toContain("ctrl-shift-v");
    });
  });

  describe("runCommands()", () => {
    let activeTerminal, newTerminal, commands;
    beforeEach(() => {
      activeTerminal = {
        element: {
          ready: () => Promise.resolve(),
        },
        run: jasmine.createSpy("activeTerminal.run"),
      };
      commands = ["command 1", "command 2"];
      newTerminal = {
        element: {
          ready: () => Promise.resolve(),
        },
        run: jasmine.createSpy("newTerminal.run"),
      };
      spyOn(Terminal, "getActiveTerminal").and.returnValue(activeTerminal);
      spyOn(Terminal, "open").and.returnValue(newTerminal);
      spyOn(Terminal, "canRunCommands").and.returnValue(Promise.resolve(true));
    });

    it("runs commands in a new terminal if configured to do so", async () => {
      lumine.config.set("terminal.behavior.runInActive", false);
      await Terminal.runCommands(commands);
      expect(Terminal.getActiveTerminal).not.toHaveBeenCalled();
      expect(newTerminal.run).toHaveBeenCalledWith("command 1");
      expect(newTerminal.run).toHaveBeenCalledWith("command 2");
    });

    it("runs commands in the active terminal if configured to do so", async () => {
      lumine.config.set("terminal.behavior.runInActive", true);
      await Terminal.runCommands(commands);
      expect(Terminal.open).not.toHaveBeenCalled();
      expect(activeTerminal.run).toHaveBeenCalledWith("command 1");
      expect(activeTerminal.run).toHaveBeenCalledWith("command 2");
    });

    it("creates a new terminal if need be, even if configured to reuse terminals", async () => {
      Terminal.getActiveTerminal.and.returnValue();
      lumine.config.set("terminal.behavior.runInActive", true);
      await Terminal.runCommands(commands);

      expect(Terminal.getActiveTerminal).toHaveBeenCalled();
      expect(newTerminal.run).toHaveBeenCalledWith("command 1");
      expect(newTerminal.run).toHaveBeenCalledWith("command 2");
    });
  });

  describe("terminal proxy methods", () => {
    let activeTerminal;
    beforeEach(() => {
      activeTerminal = {
        element: {
          ready: () => Promise.resolve(),
        },
        exit: jasmine.createSpy("activeTerminal.exit"),
        restartPtyProcess: jasmine.createSpy("activeTerminal.restartPtyProcess"),
        getSelection: jasmine.createSpy("activeTerminal.copy").and.returnValue("copied"),
        paste: jasmine.createSpy("activeTerminal.paste"),
        cwd: "some-working-directory",
        clear: jasmine.createSpy("activeTerminal.clear"),
      };
      spyOn(Terminal, "getActiveTerminal").and.returnValue(activeTerminal);
    });

    describe("close()", () => {
      it("closes the active terminal", async () => {
        await Terminal.close();
        expect(activeTerminal.exit).toHaveBeenCalled();
      });

      it("closes the terminal that dispatched the local command", async () => {
        const targetedTerminal = { exit: jasmine.createSpy("targetedTerminal.exit") };
        const element = document.createElement("terminal-view");
        const child = document.createElement("div");
        element.getModel = () => targetedTerminal;
        element.appendChild(child);
        document.body.appendChild(element);

        await lumine.commands.dispatch(child, "terminal:close");

        expect(targetedTerminal.exit).toHaveBeenCalled();
        expect(activeTerminal.exit).not.toHaveBeenCalled();
        element.remove();
      });
    });

    describe("restart()", () => {
      it("restarts the terminal", async () => {
        await Terminal.restart();
        expect(activeTerminal.restartPtyProcess).toHaveBeenCalled();
      });
    });

    describe("copy()", () => {
      it("copies text from the active terminal", async () => {
        spyOn(lumine.clipboard, "write");
        await Terminal.copy();
        expect(lumine.clipboard.write).toHaveBeenCalledWith("copied");
      });
    });

    describe("paste()", () => {
      it("pastes text into the active terminal", async () => {
        spyOn(lumine.clipboard, "read").and.returnValue(Promise.resolve("copied"));
        spyOn(lumine.pasteProviders, "handlePaste");
        await Terminal.paste();
        expect(activeTerminal.paste).toHaveBeenCalledWith("copied");
        // Text is the terminal's own business; the providers exist for what it
        // cannot write to a pty itself.
        expect(lumine.pasteProviders.handlePaste).not.toHaveBeenCalled();
      });

      it("offers the paste to the providers when the clipboard holds no text", async () => {
        spyOn(lumine.clipboard, "read").and.returnValue("");
        spyOn(lumine.pasteProviders, "handlePaste").and.returnValue(true);

        await Terminal.paste();

        let [context] = lumine.pasteProviders.handlePaste.calls.argsFor(0);
        expect(context.target.type).toBe("terminal");
        expect(context.target.model).toBe(activeTerminal);
        expect(context.target.path).toBe("some-working-directory");
        expect(activeTerminal.paste).not.toHaveBeenCalled();
      });

      it("warns when an image on the clipboard goes unclaimed", async () => {
        spyOn(lumine.clipboard, "read").and.returnValue(Promise.resolve(""));
        spyOn(lumine.clipboard, "readImage").and.returnValue(
          Promise.resolve({ isEmpty: () => false }),
        );
        spyOn(lumine.pasteProviders, "handlePaste").and.returnValue(Promise.resolve(false));
        spyOn(lumine.notifications, "addWarning");

        await Terminal.paste();

        expect(lumine.notifications.addWarning).toHaveBeenCalled();
      });

      it("stays silent when the clipboard is simply empty", async () => {
        spyOn(lumine.clipboard, "read").and.returnValue("");
        spyOn(lumine.clipboard, "readImage").and.returnValue({ isEmpty: () => true });
        spyOn(lumine.pasteProviders, "handlePaste").and.returnValue(false);
        spyOn(lumine.notifications, "addWarning");

        await Terminal.paste();

        expect(lumine.notifications.addWarning).not.toHaveBeenCalled();
        expect(activeTerminal.paste).not.toHaveBeenCalled();
      });
    });

    describe("clear()", () => {
      it("clears the active terminal", async () => {
        await Terminal.clear();
        expect(activeTerminal.clear).toHaveBeenCalled();
      });
    });
  });

  describe("theme changes", () => {
    it("re-reads its colors when a theme restyles without swapping stylesheets", async () => {
      spyOn(Terminal, "updateTheme");

      // What a theme variant switch looks like: no style sheet is added or
      // removed and the active themes do not change, so this notification is
      // the terminal's only cue that the palette moved.
      await lumine.themes.updateAppearance(() => {});
      // The update is coalesced onto a microtask so it lands in the same task,
      // and so within the cross-fade.
      await null;

      expect(Terminal.updateTheme).toHaveBeenCalled();
    });
  });

  describe("open()", () => {
    let uri;
    beforeEach(() => {
      uri = Terminal.generateUri();
      spyOn(lumine.workspace, "open");
    });

    it("handles a simple case", async () => {
      await Terminal.open(uri);
      expect(lumine.workspace.open).toHaveBeenCalledWith(uri, { location: "center" });
    });

    it("specifies a cwd if a target is given", async () => {
      let testPath = `/test/path`;
      spyOn(Terminal, "getPath").and.returnValue(testPath);
      // `cwd` is appended to the URL, but only if the target is an element.
      // TODO: Does what I just said make any sense?
      await Terminal.open(uri, { target: DIV });

      let url = new URL(lumine.workspace.open.calls.argsFor(0)[0]);
      expect(url.searchParams.get("cwd")).toBe(testPath);
    });

    it("leaves the caller's options object untouched", async () => {
      let options = {};
      await Terminal.open(uri, options);
      expect(options).toEqual({});
      expect(lumine.workspace.open.calls.argsFor(0)[1].location).toBe("center");
    });
  });

  describe("addDefaultPosition()", () => {
    it("returns a copy rather than mutating its argument", () => {
      lumine.config.set("terminal.behavior.defaultContainer", "Split Down");
      let options = {};
      let result = Terminal.addDefaultPosition(options);
      expect(result).not.toBe(options);
      expect(result.split).toBe("down");
      expect(options).toEqual({});
    });
  });

  describe("getPath()", () => {
    let treeView, clicked, selection, provider;

    beforeEach(() => {
      treeView = document.createElement("div");
      treeView.classList.add("tree-view");
      clicked = document.createElement("span");
      treeView.appendChild(clicked);
      selection = jasmine.createSpyObj("tree selection", [
        "getEntryForTarget",
        "getSelectionSnapshot",
      ]);
      selection.getEntryForTarget.and.returnValue(null);
      selection.getSelectionSnapshot.and.returnValue({
        paths: ["/project/first.js", "/project/focused.js"],
        primary: { path: "/project/focused.js" },
      });
      provider = lumine.packages.serviceHub.provide("tree-view.selection", "1.0.0", selection);
    });

    afterEach(() => provider.dispose());

    it("reads the clicked tree-view entry rather than the selection", () => {
      selection.getEntryForTarget.and.returnValue({ path: "/project/src/main.js", kind: "file" });

      expect(Terminal.getPath(clicked)).toBe("/project/src/main.js");
      expect(selection.getEntryForTarget).toHaveBeenCalledOnceWith(clicked);
      expect(selection.getSelectionSnapshot).not.toHaveBeenCalled();
    });

    it("uses the first selected path in tree order when the click missed every row", () => {
      expect(Terminal.getPath(clicked)).toBe("/project/first.js");
      expect(Terminal.getPath(document.createElement("span"))).toBeNull();
      expect(selection.getSelectionSnapshot).toHaveBeenCalledTimes(1);
    });

    it("does not substitute the selection for a synthetic root", () => {
      selection.getEntryForTarget.and.returnValue({ path: null, kind: "synthetic-root" });

      expect(Terminal.getPath(clicked)).toBeNull();
      expect(selection.getSelectionSnapshot).not.toHaveBeenCalled();
    });

    it("releases the tree selection when its provider disappears", () => {
      provider.dispose();

      expect(Terminal.getPath(clicked)).toBeNull();
      expect(selection.getEntryForTarget).not.toHaveBeenCalled();
      expect(selection.getSelectionSnapshot).not.toHaveBeenCalled();
    });

    it("reads a snapshot from older providers without a target lookup", () => {
      const older = lumine.packages.serviceHub.provide("tree-view.selection", "1.0.0", {
        getSelectionSnapshot: () => ({ paths: ["/project/older.js"] }),
      });
      try {
        expect(Terminal.getPath(clicked)).toBe("/project/older.js");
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
        expect(workspace.getActivePaneItem()).toBe(activeItem);
        expect(Terminal.getPath(label)).toBe(item.getPath());
      } finally {
        registration.dispose();
      }

      expect(Terminal.getPath(label)).toBeNull();
    });

    it("falls back to the first project path when given no target", () => {
      spyOn(lumine.project, "getPaths").and.returnValue(["/project"]);
      expect(Terminal.getPath(null)).toBe("/project");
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
      expect(offersTerminalItems(entry)).toBe(true);
    });

    it("shows the destinations flat and separates their groups", () => {
      let terminal = lumine.contextMenu
        .templateForElement(entry)
        .find((item) => item.label === "Terminal");
      expect(terminal.submenu.map((item) => item.label ?? item.type)).toEqual([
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
      ]);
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
      expect(commands).toContain("terminal:open");
      expect(
        commands.every(
          (command) => command === "terminal:open" || command.endsWith("-context-menu"),
        ),
      ).toBe(true);
    });

    // The whole point of scoping to an entry: the tree view is a container, and
    // every click inside it walks past the container on its way up.
    it("offers nothing on the empty area of the tree view", () => {
      expect(offersTerminalItems(list)).toBe(false);
      expect(offersTerminalItems(treeView)).toBe(false);
    });

    it("offers nothing on a special-root section header", () => {
      let specialRoot = document.createElement("li");
      specialRoot.classList.add("tree-view-row", "entry", "directory", "tree-view-special-root");
      list.appendChild(specialRoot);
      expect(offersTerminalItems(specialRoot)).toBe(false);
    });

    it("offers nothing while several entries are selected", () => {
      list.classList.remove("full-menu");
      list.classList.add("multi-select");
      expect(offersTerminalItems(entry)).toBe(false);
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

      expect(offersTerminalItems(tab)).toBe(true);
      // The blank strip past the last tab names no file at all.
      expect(offersTerminalItems(tabBar)).toBe(false);
    });
  });

  describe("the context-menu commands", () => {
    const ENTRY_PATH = "/project/src/main.js";
    let entry, provider;

    beforeEach(() => {
      spyOn(Terminal, "open");
      spyOn(lumine.workspace, "showDockItem");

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
      jasmine.attachToDOM(workspaceElement);
      workspaceElement.appendChild(treeView);
    });

    afterEach(() => provider.dispose());

    function lastOpen() {
      let uri, options;
      if (lumine.workspace.showDockItem.calls.any()) {
        let item;
        [item, options] = lumine.workspace.showDockItem.calls.mostRecent().args;
        uri = item.getURI();
      } else {
        [uri, options] = Terminal.open.calls.mostRecent().args;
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
        expect(lastOpen().cwd).toBe(ENTRY_PATH);
      });
    }

    // The tree view is itself a dock item, so without this the terminal would
    // be split into the sidebar beside the tree.
    it("opens into the workspace center rather than the tree view's dock", () => {
      lumine.commands.dispatch(entry, "terminal:open");
      expect(lastOpen().options.location).toBe("center");
    });

    // `lumine.workspace.getPaneContainers()` is heterogeneous: the docks are
    // `Dock`s and answer `getElement()`, the center is a `WorkspaceCenter` and
    // does not — and it comes first, so asking the list for an element threw
    // on every dispatch that was not from the tree view.
    describe("dispatched from an editor", () => {
      let editor;

      beforeEach(async () => {
        jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
        editor = await lumine.workspace.open();
      });

      it("opens in the center for an editor in the workspace center", () => {
        lumine.commands.dispatch(editor.getElement(), "terminal:open");
        expect(lastOpen().options.location).toBe("center");
      });

      it("opens in the dock holding the editor it was dispatched from", async () => {
        let dock = lumine.workspace.getBottomDock();
        editor.getAllowedLocations = () => ["center", "bottom"];
        await lumine.workspace.movePaneItem(editor, { targetPane: dock.getActivePane() });
        dock.show();

        lumine.commands.dispatch(editor.getElement(), "terminal:open");
        expect(lastOpen().options.location).toBe("bottom");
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
      expect(model.sessionId).toBe(new URL(serialized.uri).host);
      expect(Terminal.terminals.has(model)).toBe(true);
      model.destroy();
    });

    it("restores nothing when the setting is off", () => {
      Config.set("behavior.relaunchTerminalsOnStartup", false);
      expect(Terminal.deserializeTerminalModel(serialized)).toBeUndefined();
    });
  });
});
