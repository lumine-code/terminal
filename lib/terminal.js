const { CompositeDisposable, Disposable, ServiceSelection } = require("lumine");
const Logger = require("./log");
const { setLauncher, setMcpBridge, setOpenExternal } = require("./runtime-state");

let configModule;
let utilsModule;
const getConfigModule = () => (configModule ||= require("./config"));
const getUtilsModule = () => (utilsModule ||= require("./utils"));
const BASE_URI = "terminal://";
const MODEL_KIND = Symbol.for("lumine.terminal.model-kind");
const isElement = (value) => value?.nodeType === 1 && Boolean(value.ownerDocument);
const servicePublishers = {
  launcher: setLauncher,
  openExternal: setOpenExternal,
  mcpBridge: setMcpBridge,
};

// The entrypoint is loaded while the package is activated, before any
// terminal has been opened. Keep the xterm renderer, its addons and the PTY
// worker behind these accessors so activation only installs the public
// commands/openers. The first view (or operation that needs the model) pays
// for the corresponding runtime once, and concurrent callers share the same
// module cache.
let terminalElementModule;
let terminalModelModule;
let ptyModule;

function getTerminalElement() {
  if (!terminalElementModule) {
    // Etch holds its scheduler per copy of the library, and this package
    // resolves its own copy — so the assignment the editor makes on core's
    // copy never reaches it. Configure it immediately before the first view
    // module is loaded, rather than loading etch during package activation.
    require("@lumine-code/etch").setScheduler(lumine.views);
    terminalElementModule = require("./element");
    // `element.js` imports the PTY implementation as part of the same lazy
    // boundary. Keep its module handle so deactivation can release a host
    // that was actually started, without requiring PTY for an unused package.
    ptyModule ??= require("./pty");
  }
  return terminalElementModule.TerminalElement;
}

function getTerminalModel() {
  terminalModelModule ??= require("./model");
  return terminalModelModule.TerminalModel;
}

function getIsSafeSignal() {
  terminalModelModule ??= require("./model");
  return terminalModelModule.isSafeSignal;
}

function isTerminalModel(item) {
  return item?.[MODEL_KIND] === "terminal" && getTerminalModel().is(item);
}

// Scan only the suffix. An end-anchored run of line breaks can backtrack
// quadratically through a large block of blank lines inside a selection.
function trimTrailingLineBreaks(text) {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "\n" || text[end - 1] === "\r")) end--;
  return text.slice(0, end);
}

// The elements a context-menu command may be dispatched from: an editor, a
// tree-view entry, or a tab. Kept in step with the same selector in
// `menus/main.json`, which decides where the items appear; this one decides
// where they are allowed to run.
const CONTEXT_MENU_SCOPES = [
  "lumine-text-editor:not([mini])",
  ".tree-view .full-menu .entry:not(.tree-view-special-root)",
  "lumine-pane[data-active-item-path] .tab.active",
];

class Terminal {
  static provideBackgroundTips() {
    return {
      packageName: "terminal",
      tips: [
        "You can open a terminal beside your code with {{ 'terminal:open' | keystroke }}",
        "You can run the selected text in a terminal with {{ 'terminal:run-selected-text' | keystroke }}",
      ],
    };
  }

  static activated = false;

  static initialize({ subscriptions }) {
    this.terminals ??= new Set();
    subscriptions.add(
      lumine.views.addViewProvider((model) => {
        if (!isTerminalModel(model)) return;
        const element = getTerminalElement().create();
        element.initialize(model);
        return element;
      }),
    );
  }

  static activate() {
    this.activated = true;
    const treeSelection = new ServiceSelection();
    this.subscriptions = new CompositeDisposable(treeSelection);
    const owner = (this.owner = {
      subscriptions: this.subscriptions,
      terminals: this.terminals,
      treeSelection,
      edges: {
        launcher: new Set(),
        openExternal: new Set(),
        mcpBridge: new Set(),
      },
      retired: false,
    });
    this.consumeLauncher = (service) => this.consumeService(owner, "launcher", service);
    this.consumeOpenExternal = (service) => this.consumeService(owner, "openExternal", service);
    this.consumeMcpBridge = (service) => this.consumeService(owner, "mcpBridge", service);
    this.consumeTreeViewSelection = (service, delivery) =>
      owner.retired ? new Disposable() : treeSelection.add(service, delivery);
    this.previousFocus = null;
    this.previousFocusByDocument = new Map();

    // The workspace observers below report all existing panes, items and dock
    // visibilities as soon as they are registered. Until a terminal exists,
    // none of those notifications can affect terminal ordering. Besides doing
    // needless work, recalculating an empty set pulls the configuration
    // helpers into the synchronous activation path.
    const recalculateActive = () => {
      if (this.terminals.size > 0) getTerminalModel().recalculateActive(this.terminals);
      lumine.commands.invalidateAvailability();
    };

    Logger.initialize();

    // A context-menu command opens a terminal for whatever was right-clicked,
    // so the clicked element decides both the working directory and — for the
    // command that honors the user's default container — which pane container
    // that default is applied in.
    const resolveContextMenuOptions = (target) => {
      let result = {};
      if (!isElement(target)) return result;

      let cwd = this.getPath(target);
      if (cwd) result.cwd = cwd;

      if (target.closest(".tree-view")) {
        // The tree view is itself a dock item, so its own container is the
        // sidebar. A terminal opened from it belongs in the workspace center,
        // not squeezed in beside the tree.
        result.location = "center";
      } else {
        // `getPaneContainers()` is heterogeneous: the three docks are `Dock`s
        // and expose `getElement()`, while the center is a `WorkspaceCenter`
        // wrapping a pane container it never hands out. So ask the docks by
        // containment, and read anything else in a pane container as the
        // center's, which is the only one left.
        let dock = lumine.workspace
          .getPaneContainers()
          .find((paneContainer) => paneContainer.getElement?.().contains(target));
        if (dock) {
          result.location = dock.getLocation();
        } else if (target.closest("lumine-pane-container")) {
          result.location = "center";
        }
      }

      return result;
    };

    this.subscriptions.add(
      // Add an opener for the terminal emulator.
      lumine.workspace.addOpener((uri) => {
        if (!uri.startsWith(BASE_URI)) return undefined;
        let item = new (getTerminalModel())({
          uri,
          terminals: this.terminals,
        });
        return item;
      }),

      // Keep track of where terminal pane items are moved.
      lumine.workspace.observePanes((pane) => {
        this.subscriptions.add(
          pane.observeItems((item) => {
            if (isTerminalModel(item)) {
              item.moveToPane(pane);
              recalculateActive();
            }
          }),
        );
      }),

      // Add callbacks to run for current and future active items on active
      // panes.
      lumine.workspace.observeActivePaneItem(recalculateActive),

      // Commands.
      lumine.commands.add("lumine-workspace", {
        "terminal:focus": {
          description: "Focus the active terminal, opening one if there is none.",
          didDispatch: () => this.focus(),
        },
        "terminal:open": {
          description: "Open a terminal wherever the settings say new ones go.",
          didDispatch: ({ target }) => {
            let { cwd, ...opts } = resolveContextMenuOptions(target);
            return this.openNewTerminal({ ...this.addDefaultPosition(opts), cwd });
          },
        },
        "terminal:open-center": {
          description: "Open a terminal as a tab in the editor area.",
          didDispatch: () => {
            this.openInCenterOrDock(lumine.workspace.getCenter());
          },
        },
        "terminal:open-split-up": {
          description: "Open a terminal in a pane above the active one.",
          didDispatch: () => {
            this.open(this.generateUri(), { split: "up" });
          },
        },
        "terminal:open-split-down": {
          description: "Open a terminal in a pane below the active one.",
          didDispatch: () => {
            this.open(this.generateUri(), { split: "down" });
          },
        },
        "terminal:open-split-left": {
          description: "Open a terminal in a pane to the left of the active one.",
          didDispatch: () => {
            this.open(this.generateUri(), { split: "left" });
          },
        },
        "terminal:open-split-right": {
          description: "Open a terminal in a pane to the right of the active one.",
          didDispatch: () => {
            this.open(this.generateUri(), { split: "right" });
          },
        },
        "terminal:open-bottom-dock": {
          description: "Open a terminal in the dock along the bottom.",
          didDispatch: () => {
            return this.openNewTerminal({ location: "bottom" });
          },
        },
        "terminal:open-left-dock": {
          description: "Open a terminal in the dock along the left.",
          didDispatch: () => {
            return this.openNewTerminal({ location: "left" });
          },
        },
        "terminal:open-right-dock": {
          description: "Open a terminal in the dock along the right.",
          didDispatch: () => {
            return this.openNewTerminal({ location: "right" });
          },
        },
        "terminal:close-all": {
          description: "End every terminal session and close all their tabs.",
          isAvailable: () => this.terminals.size > 0,
          didDispatch: () => {
            this.exitAllTerminals();
          },
        },
        "terminal:insert-selected-text": {
          description: "Type the editor selection into the terminal, unrun.",
          isAvailable: (event) =>
            Boolean(this.editorForSelection(event) && this.getActiveTerminal()),
          didDispatch: (event) => this.insertSelection(event),
        },
        "terminal:run-selected-text": {
          description: "Send the editor selection to the terminal and run it.",
          isAvailable: (event) => Boolean(this.editorForSelection(event)),
          didDispatch: (event) => this.runSelection(event),
        },
        "terminal:focus-next": {
          description: "Move focus to the next terminal that is open.",
          didDispatch: () => this.focusNext(),
        },
        "terminal:focus-previous": {
          description: "Move focus to the previous terminal that is open.",
          didDispatch: () => this.focusPrevious(),
        },
      }),
      lumine.commands.add("terminal-view", {
        "terminal:close": {
          description: "End this terminal's session and close its tab.",
          didDispatch: (event) => this.close(event),
        },
        "core:copy": (event) => {
          return this.copy(event);
        },
        "core:paste": (event) => {
          return this.paste(event);
        },
        "terminal:paste-image": {
          description: "Write the clipboard image to a file and paste its path.",
          didDispatch: (event) => {
            return this.pasteImage(this.inferTerminalModel(event), { explicit: true });
          },
        },
        "core:select-all": (event) => {
          return this.selectAll(event);
        },
        "terminal:send-sigint": {
          description: "Interrupt whatever the terminal is running, as Ctrl-C does.",
          didDispatch: (event) => {
            let element = this.inferTerminalElement(event);
            if (!element || !element.terminal) return;
            return element.sendSignal("SIGINT");
          },
        },
        "terminal:set-selection-as-find-pattern": {
          description: "Search the terminal for whatever is selected in it.",
          didDispatch: (event) => {
            let element = this.inferTerminalElement(event);
            if (!element || !element.terminal) return;
            let selection = element.terminal.getSelection();

            let didShow = element.showFind(selection);
            if (!didShow) event.abortKeyBinding();
          },
        },
        "terminal:restart": {
          description: "End this terminal's session and start a fresh one in place.",
          didDispatch: (event) => {
            return this.restart(event);
          },
        },
        "terminal:unfocus": {
          description: "Return focus to what was active before the terminal.",
          didDispatch: (event) => {
            return this.unfocus(event);
          },
        },
        "terminal:clear": {
          description: "Wipe the scrollback, leaving the session running.",
          didDispatch: (event) => {
            return this.clear(event);
          },
        },
        "terminal:find": {
          description: "Search the terminal's scrollback for text.",
          didDispatch: (event) => {
            let element = this.inferTerminalElement(event);
            if (!element) return;

            let didShow = element.showFind();
            if (!didShow) event.abortKeyBinding();
          },
        },
        "terminal:find-next": {
          description: "Move to the next match in the terminal's scrollback.",
          didDispatch: (event) => {
            let element = this.inferTerminalElement(event);
            if (!element) return;

            let didRespond = element.findNext();
            if (!didRespond) event.abortKeyBinding();
          },
        },
        "terminal:find-previous": {
          description: "Move to the previous match in the terminal's scrollback.",
          didDispatch: (event) => {
            let element = this.inferTerminalElement(event);
            if (!element) return;

            let didRespond = element.findPrevious();
            if (!didRespond) event.abortKeyBinding();
          },
        },
        "terminal:previous-command": {
          description: "Scroll back to where the previous command was entered.",
          didDispatch: (event) => {
            this.inferTerminalElement(event)?.scrollToPreviousCommand();
          },
        },
        "terminal:next-command": {
          description: "Scroll on to where the next command was entered.",
          didDispatch: (event) => {
            this.inferTerminalElement(event)?.scrollToNextCommand();
          },
        },
      }),

      lumine.commands.add(".terminal-find-palette lumine-text-editor", {
        "core:cancel": (event) => {
          let element = this.inferTerminalElement(event);
          if (!element) return;

          let didHide = element.hideFind();
          if (!didHide) event.abortKeyBinding();
        },
      }),

      // Commands for the right-click context menu. Each one opens a terminal
      // in the directory of whatever was clicked: a tree-view entry, a tab's
      // file, or the editor's file, falling back to the project root when the
      // click yields no path.
      //
      // These commands name their destination, so they need nothing from the
      // click but the directory. The default-position command is the global
      // `terminal:open` above: sharing it with the keymap lets the context menu
      // show its keystroke.
      ...CONTEXT_MENU_SCOPES.map((selector) =>
        lumine.commands.add(selector, {
          "terminal:open-center-context-menu": {
            didDispatch: ({ target }) => {
              let { cwd } = resolveContextMenuOptions(target);
              this.open(this.generateUri(cwd ? { cwd } : {}), { location: "center" });
            },
          },
          "terminal:open-split-up-context-menu": {
            didDispatch: ({ target }) => {
              let { cwd } = resolveContextMenuOptions(target);
              this.open(this.generateUri(cwd ? { cwd } : {}), { split: "up", location: "center" });
            },
          },
          "terminal:open-split-down-context-menu": {
            didDispatch: ({ target }) => {
              let { cwd } = resolveContextMenuOptions(target);
              this.open(this.generateUri(cwd ? { cwd } : {}), {
                split: "down",
                location: "center",
              });
            },
          },
          "terminal:open-split-left-context-menu": {
            didDispatch: ({ target }) => {
              let { cwd } = resolveContextMenuOptions(target);
              this.open(this.generateUri(cwd ? { cwd } : {}), {
                split: "left",
                location: "center",
              });
            },
          },
          "terminal:open-split-right-context-menu": {
            didDispatch: ({ target }) => {
              let { cwd } = resolveContextMenuOptions(target);
              this.open(this.generateUri(cwd ? { cwd } : {}), {
                split: "right",
                location: "center",
              });
            },
          },
          "terminal:open-split-bottom-dock-context-menu": {
            didDispatch: ({ target }) => {
              let { cwd } = resolveContextMenuOptions(target);
              return this.openNewTerminal({ location: "bottom", cwd });
            },
          },
          "terminal:open-split-left-dock-context-menu": {
            didDispatch: ({ target }) => {
              let { cwd } = resolveContextMenuOptions(target);
              return this.openNewTerminal({ location: "left", cwd });
            },
          },
          "terminal:open-split-right-dock-context-menu": {
            didDispatch: ({ target }) => {
              let { cwd } = resolveContextMenuOptions(target);
              return this.openNewTerminal({ location: "right", cwd });
            },
          },
        }),
      ),
    );

    // Config edits can arrive in bursts. CSS cascade changes are already
    // coalesced by core and repaint directly within the theme cross-fade.
    let updateTheme = getUtilsModule().coalesce(() => this.updateTheme());

    this.subscriptions.add(
      // Immediately apply new theme colors if anything changes in the
      // "appearance" section.
      lumine.config.onDidChange("terminal.appearance", updateTheme),
      lumine.themes.onDidChangeVariables(() => this.updateTheme()),
    );

    let docks = [
      lumine.workspace.getRightDock(),
      lumine.workspace.getLeftDock(),
      lumine.workspace.getBottomDock(),
    ];

    let dockDisposables = docks.map((dock) => dock.observeVisible(recalculateActive));

    this.subscriptions.add(...dockDisposables);

    const focused = this.previousFocusByDocument;
    const focusSubscriptions = this.subscriptions;
    focusSubscriptions.add(
      lumine.workspace.observeWindows((presentation) => {
        if (focusSubscriptions.disposed || this.owner !== owner) return;
        const document = presentation.getDocument();
        const onFocusIn = (event) => {
          if (focusSubscriptions.disposed || this.owner !== owner) return;
          const target = this.describeFocus(event.target);
          if (target) {
            this.previousFocus = target;
            focused.set(document, target);
          }
        };
        document.addEventListener("focusin", onFocusIn);
        const subscriptions = new CompositeDisposable(
          new Disposable(() => document.removeEventListener("focusin", onFocusIn)),
          presentation.onWillDestroy(() => {
            focused.delete(document);
            focusSubscriptions.remove(subscriptions);
            subscriptions.dispose();
          }),
        );
        focusSubscriptions.add(subscriptions);
      }),
    );
  }

  static describeFocus(target) {
    if (!isElement(target)) return null;
    if (target.closest("terminal-view")) return null;

    const pane = target.closest("lumine-pane")?.getModel?.();
    const item = pane?.getActiveItem?.();
    if (item) return isTerminalModel(item) ? null : { type: "item", item };
    return { type: "element", element: target };
  }

  static inferTerminalModel(event) {
    if (!event) {
      return this.getActiveTerminal();
    }
    let element = this.inferTerminalElement(event);
    return element?.getModel() ?? this.getActiveTerminal();
  }

  static inferTerminalElement(event) {
    if (!isElement(event?.target)) return null;
    return event.target.closest("terminal-view");
  }

  static async open(uri, options = {}) {
    let url = new URL(uri);
    // Copied so filling in the location below never writes into the caller's
    // object.
    let opts = { ...options };
    // When calling `lumine.workspace.open` with a URI, Lumine does not consider
    // the active pane container when choosing a location for the new item. So
    // we must force it to do so by inspecting the active pane container and
    // turning it into a string suitable for passing to `options.location`.
    opts.location ??= this.getActiveWorkspaceLocation();
    if (isElement(opts.target) && !url.searchParams.has("cwd")) {
      let cwd = this.getPath(opts.target);
      if (cwd) {
        url.searchParams.set("cwd", cwd);
      }
    }

    Logger.debug("Opening with options:", opts, url.href);

    return await lumine.workspace.open(url.href, opts);
  }

  static openNewTerminal({ cwd, ...options } = {}) {
    const uri = this.generateUri(cwd ? { cwd } : {});
    const location = options.location ?? this.getActiveWorkspaceLocation();
    const dock = {
      left: lumine.workspace.getLeftDock(),
      right: lumine.workspace.getRightDock(),
      bottom: lumine.workspace.getBottomDock(),
    }[location];
    if (!dock || (options.pane && options.pane !== dock.getActivePane())) {
      return this.open(uri, options);
    }

    const item = new (getTerminalModel())({ uri, terminals: this.terminals });
    const opened = lumine.workspace.showDockItem(item, {
      location,
      split: options.split,
      focus: options.activatePane !== false,
    });
    if (opened !== item && !lumine.workspace.paneForItem(item)) item.destroy();
    return opened;
  }

  static getActiveWorkspaceLocation(activeContainer) {
    activeContainer ??= lumine.workspace.getActivePaneContainer();
    switch (activeContainer) {
      case lumine.workspace.getCenter():
        return "center";
      case lumine.workspace.getBottomDock():
        return "bottom";
      case lumine.workspace.getLeftDock():
        return "left";
      case lumine.workspace.getRightDock():
        return "right";
      default:
        return undefined;
    }
  }

  static close(event) {
    let model = this.inferTerminalModel(event);
    if (!model) return;
    model.exit();
  }

  static restart(event) {
    let model = this.inferTerminalModel(event);
    if (!model) return;
    model.restartPtyProcess();
  }

  static copy(event) {
    let model = this.inferTerminalModel(event);
    if (!model) return;
    let text = model.getSelection();
    return lumine.clipboard.write(text ?? "");
  }

  static async paste(event) {
    let model = this.inferTerminalModel(event);
    if (!model) return;

    let textToPaste = await lumine.clipboard.read();
    if (textToPaste) {
      model.paste(textToPaste);
      return;
    }

    // A clipboard holding only an image reads as empty text, so writing it to
    // the pty would do nothing at all. Offer the paste to the registry first:
    // that is how a package like `image-paste` gets to save the image and type
    // its path, which is the only form a program running in the shell can read.
    return this.pasteImage(model);
  }

  /**
   * Offer this terminal's paste to the paste providers, so one of them can turn
   * a clipboard image into a file and write its path into the terminal.
   *
   * Returns a Promise resolving to `true` when a provider claimed the paste.
   */
  static async pasteImage(model, { explicit = false } = {}) {
    if (!model) return false;

    let claimed = await lumine.pasteProviders.handlePaste({
      target: { type: "terminal", model, path: model.cwd },
      clipboard: lumine.clipboard,
      explicit,
    });
    if (claimed) return true;

    // Nothing claimed it. An empty clipboard is not worth a notification — a
    // provider that recognized the image and declined has already said so —
    // but an image nobody can handle means no image-paste-style package is
    // installed, and the user is owed the reason nothing happened.
    if (!(await lumine.clipboard.readImage()).isEmpty()) {
      lumine.notifications.addWarning("No package is installed to paste images into a terminal.", {
        description:
          "Install the `image-paste` package to save a clipboard image into the project and write its path into the terminal.",
      });
    }
    return false;
  }

  static selectAll(event) {
    let model = this.inferTerminalModel(event);
    if (!model) return;
    model.selectAll();
  }

  static clear(event) {
    let model = this.inferTerminalModel(event);
    if (!model) return;
    model.clear();
  }

  /**
   * Service function for opening a terminal.
   */
  static async openTerminal(options = {}) {
    options = this.addDefaultPosition(options);
    let result = await this.open(this.generateUri(), options);
    // An open can decline, e.g. when the workspace center is full.
    if (!result) return null;
    return result;
  }

  /**
   * Function for sending a signal to the active terminal.
   *
   * It's risky to allow arbitrary control of a terminal to another package.
   * The `run` method gets around it by prompting the user with the exact
   * command that was requested to run. This method gets around it by allowing
   * only one of three signals: `SIGINT`, `SIGQUIT`, or `SIGTERM`.
   */
  // Intentionally not exposed via the package service: it would need the same
  // user-approval safeguards as `run`.
  static async sendSignal(signal) {
    if (!getIsSafeSignal()(signal)) return;

    let terminal = this.getActiveTerminal();
    if (!terminal || !terminal.element) return false;
    await terminal.element.ready();

    terminal.element.sendSignal(signal);
  }

  static async canRunCommands(commands) {
    let serializedCommands = JSON.stringify(commands);
    if (
      (getConfigModule().Config.get("advanced.allowedCommands") ?? []).includes(serializedCommands)
    ) {
      return true;
    }
    let disposable = undefined;
    return new Promise((resolve) => {
      let notification = lumine.notifications.addInfo("Terminal: Approve commands", {
        description: `A package wants to run the command(s) above. If this is OK, click **Allow Once**. You may also choose **Allow Always** to remember your approval for this specific list of commands.`,
        detail: commands.join("\n"),
        dismissable: true,
        buttons: [
          {
            text: "Refuse",
            className: "btn-error",
            onDidClick() {
              disposable?.dispose();
              notification.dismiss();
              resolve(false);
            },
          },
          {
            text: "Allow Once",
            onDidClick() {
              disposable?.dispose();
              notification.dismiss();
              resolve(true);
            },
          },
          {
            text: "Allow Always",
            onDidClick() {
              disposable?.dispose();
              let allowedCommands = getConfigModule().Config.get("advanced.allowedCommands") ?? [];
              getConfigModule().Config.set("advanced.allowedCommands", [
                ...allowedCommands,
                serializedCommands,
              ]);
              notification.dismiss();
              resolve(true);
            },
          },
        ],
      });

      // If the user dismisses the notification via the close icon, it'll be
      // treated the same as if they'd clicked “Refuse.”
      //
      // If one of the other buttons is clicked first, in theory this
      // disposable will be disposed of before it can execute.
      disposable = notification.onDidDismiss(() => {
        disposable?.dispose();
        resolve(false);
      });
    });
  }

  /**
   * Service function which opens a terminal and runs the given commands.
   *
   * Configuration determines whether a new terminal is opened or an existing
   * terminal is reused.
   *
   * Returns a boolean indicating whether the commands actually ran. There are
   * several reasons why the commands might not run, including: (a) the
   * terminal wasn’t yet active, and (b) the user might not have approved the
   * requested commands.
   */
  static async runCommands(commands) {
    let terminal;
    if (getConfigModule().Config.get("behavior.runInActive")) {
      terminal = this.getActiveTerminal();
    }
    if (!terminal) {
      terminal = await this.open(this.generateUri(), this.addDefaultPosition());
    }
    // An open can decline, e.g. when the workspace center is full.
    if (!terminal?.element) return false;
    await terminal.element.ready();

    // Ensure these commands are approved by the user — either already
    // whitelisted or shown to the user in a prompt so that they can
    // approve/reject.
    if (!(await this.canRunCommands(commands))) {
      return false;
    }

    for (let command of commands) {
      terminal.run(command);
    }
    return true;
  }

  static async openInCenterOrDock(centerOrDock, options = {}) {
    let location;
    switch (centerOrDock) {
      case lumine.workspace.getBottomDock():
        location = "bottom";
        break;
      case lumine.workspace.getLeftDock():
        location = "left";
        break;
      case lumine.workspace.getRightDock():
        location = "right";
        break;
      case lumine.workspace.getCenter():
        location = "center";
        break;
      default:
        location = undefined;
    }
    options.location ??= location;
    let { cwd, ...opts } = options;
    let uri = cwd ? this.generateUri({ cwd }) : this.generateUri();
    return await this.open(uri, opts);
  }

  // Given an element that the user clicked on, attempt to infer a path.
  static getPath(target) {
    if (!target) {
      let [firstPath] = lumine.project.getPaths();
      return firstPath ?? null;
    }

    const workspace = lumine.workspace;
    const selection = this.treeViewSelection;
    const entry = selection?.getEntryForTarget?.(target);
    if (entry) return entry.path;
    const element = target.nodeType === 1 ? target : target.parentElement;
    if (element?.closest(".tree-view")) {
      if (workspace.getWindowForElement(target)?.isMain() === false) return null;
      return selection?.getSelectionSnapshot?.()?.paths[0] ?? null;
    }

    const item =
      workspace.getPaneItemForTarget(target) ?? workspace.getTextEditorForElement(element);
    return item?.getPath?.() ?? null;
  }

  // Given an existing set of options to pass to `lumine.workspace.open`,
  // augments it with the default destination, if needed.
  static addDefaultPosition(options = {}) {
    // Copied so the defaults below land on the returned object, never on the
    // caller's.
    options = { ...options };
    let position = getConfigModule().Config.get("behavior.defaultContainer");
    switch (position) {
      case "Center": {
        let pane = lumine.workspace.getActivePane();
        if (pane && !("pane" in options)) {
          options.pane = pane;
        }
        break;
      }
      case "Split Up":
        if (!("split" in options)) {
          options.split = "up";
        }
        break;
      case "Split Down":
        if (!("split" in options)) {
          options.split = "down";
        }
        break;
      case "Split Left":
        if (!("split" in options)) {
          options.split = "left";
        }
        break;
      case "Split Right":
        if (!("split" in options)) {
          options.split = "right";
        }
        break;
      case "Bottom Dock": {
        let pane = lumine.workspace.getBottomDock().getActivePane();
        if (pane && !("pane" in options)) {
          options.pane = pane;
        }
        break;
      }
      case "Left Dock": {
        let pane = lumine.workspace.getLeftDock().getActivePane();
        if (pane && !("pane" in options)) {
          options.pane = pane;
        }
        break;
      }
      case "Right Dock": {
        let pane = lumine.workspace.getRightDock().getActivePane();
        if (pane && !("pane" in options)) {
          options.pane = pane;
        }
        break;
      }
    }
    return options;
  }

  static deactivate() {
    const owner = this.owner;
    const subscriptions = this.subscriptions;
    const terminals = this.terminals;
    const host = ptyModule?.PtyHost.hasShared() ? ptyModule.PtyHost.shared() : null;
    this.owner = null;
    this.subscriptions = null;
    this.terminals = new Set();
    this.activated = false;
    this.previousFocus = null;
    this.previousFocusByDocument?.clear();
    if (owner) {
      owner.retired = true;
      for (const edges of Object.values(owner.edges)) {
        for (const edge of edges) edge.payload = null;
        edges.clear();
      }
    }
    setLauncher(null);
    setMcpBridge(null);
    setOpenExternal(null);
    Logger.destroy();
    subscriptions?.dispose();
    for (const terminal of terminals || []) {
      if (terminal.pane) terminal.exit();
      else terminal.destroy();
    }
    // The shared worker process outlives any one terminal, so nothing else
    // will end it.
    // Do not load the PTY worker module merely to deactivate a package that
    // never opened a terminal.
    host?.end();
  }

  static updateTheme() {
    for (let terminal of this.terminals) {
      terminal.updateTheme();
    }
  }

  static deserializeTerminalModel(serializedModel) {
    // The package-owned deserializer proxy requires and initializes this module
    // and installs its runtime schema before invoking the synchronous method.
    if (!getConfigModule().Config.get("behavior.relaunchTerminalsOnStartup")) {
      return;
    }
    return new (getTerminalModel())({
      uri: serializedModel.uri,
      terminals: this.terminals,
    });
  }

  static exitAllTerminals() {
    for (let terminal of this.terminals) {
      terminal.exit();
    }
  }

  static async insertSelection(event) {
    const terminal = this.getActiveTerminal();
    if (!terminal) return false;
    return this.sendSelection(event, "paste", { terminal });
  }

  static async runSelection(event) {
    return this.sendSelection(event, "run", { create: true, terminal: this.getActiveTerminal() });
  }

  static async sendSelection(event, operation, options) {
    const source = this.captureSelectedText(event);
    if (!source) return false;
    const owner = this.owner;
    try {
      if (!source.text) return false;
      return await this.performOnActiveTerminal(async (terminal) => {
        if (this.owner !== owner || owner?.retired || source.editor.isDestroyed()) return false;
        const accepted = await terminal[operation](source.text);
        if (accepted === false) return false;
        this.advanceSelection(source);
        return true;
      }, options);
    } finally {
      source.subscriptions?.dispose();
    }
  }

  static async performOnActiveTerminal(
    operation,
    { create = false, terminal = this.getActiveTerminal() } = {},
  ) {
    terminal ??= create ? await this.getOrCreateActiveTerminal() : null;
    if (!terminal) return false;
    if (terminal.waitForElement) await terminal.waitForElement();
    if (terminal.element?.ready) await terminal.element.ready();
    if (!this.terminals.has(terminal)) return false;
    return operation(terminal);
  }

  static async getOrCreateActiveTerminal() {
    let activeTerminal = this.getActiveTerminal();
    if (!activeTerminal) {
      activeTerminal = await this.openTerminal();
    }
    return activeTerminal;
  }

  static getActiveTerminal() {
    return Array.from(this.terminals).find((term) => term.isActive());
  }

  static editorForSelection(event) {
    const element = event?.target?.closest?.("lumine-text-editor:not([mini])");
    const editor =
      element?.getModel?.() ??
      (event?.context
        ? (event.context.embeddedEditor ?? event.context.editor ?? null)
        : event?.target
          ? lumine.workspace
              .getWindowForElement(event.target)
              ?.getEditorContainer()
              .getActiveEmbeddedTextEditor()
          : lumine.workspace.getActiveTextEditor());
    return editor && !editor.isDestroyed() ? editor : null;
  }

  static captureSelectedText(event) {
    const editor = this.editorForSelection(event);
    if (!editor) return null;
    const range = editor.getSelectedBufferRange();
    const buffer = editor.getBuffer();
    const selected = !range.isEmpty();
    const length = selected
      ? buffer.getTextLengthInRange(range)
      : buffer.lineLengthForRow(range.start.row);
    const configured = lumine.config.get("terminal.maximumEditorInputLength");
    const maximum =
      Number.isSafeInteger(configured) && configured > 0
        ? Math.min(configured, 16 * 1024 * 1024)
        : 1024 * 1024;
    if (length > maximum) {
      lumine.notifications.addWarning("Editor text exceeds the terminal input budget", {
        detail: `The complete selection or current line is ${length} UTF-16 code units; the configured limit is ${maximum}. Nothing was sent.`,
        dismissable: true,
      });
      return null;
    }
    // Read exactly the range we measured. Only the current-line command moves
    // the cursor after delivery, so an explicit selection needs no observers.
    if (selected) return { editor, text: trimTrailingLineBreaks(buffer.getTextInRange(range)) };

    const source = {
      editor,
      position: range.start.copy(),
      text: editor.lineTextForBufferRow(range.start.row),
      changed: false,
    };
    const markChanged = () => {
      source.changed = true;
    };
    source.subscriptions = new CompositeDisposable(
      editor.onDidChange(markChanged),
      editor.onDidChangePath(markChanged),
      editor.onDidChangeCursorBufferPosition(markChanged),
      editor.onDidChangeSelectionBufferRange(markChanged),
    );
    return source;
  }

  static advanceSelection(source) {
    if (
      source.position &&
      !source.changed &&
      !source.editor.isDestroyed() &&
      source.editor.getCursorBufferPosition().isEqual(source.position)
    )
      source.editor.moveDown(1);
  }

  static getSelectedText(event) {
    const source = this.captureSelectedText(event);
    if (!source) return "";
    try {
      this.advanceSelection(source);
      return source.text;
    } finally {
      source.subscriptions?.dispose();
    }
  }

  static focus() {
    if (this.terminals.size === 0) {
      this.openTerminal();
      return;
    }

    let activeTerminal = Array.from(this.terminals).find((term) => term.activeIndex === 0);
    activeTerminal?.focusTerminal(true);
  }

  static focusNext() {
    if (this.terminals.size === 0) {
      this.openTerminal();
      return;
    }

    let list = Array.from(this.terminals);
    let nextIndex = list.findIndex((t) => t.activeIndex === 0) + 1;
    if (nextIndex >= list.length) {
      nextIndex -= list.length;
    }
    list[nextIndex].focusTerminal(true);
  }

  static focusPrevious() {
    if (this.terminals.size === 0) {
      this.openTerminal();
      return;
    }

    let list = Array.from(this.terminals);
    let prevIndex = list.findIndex((t) => t.activeIndex === 0) - 1;
    if (prevIndex < 0) {
      prevIndex += list.length;
    }
    list[prevIndex].focusTerminal(true);
  }

  static unfocus(event) {
    const presentation = lumine.workspace.resolveCommandContext(event).window;
    const document = presentation?.getDocument() ?? lumine.workspace.getMainWindow().getDocument();
    const belongsHere = (target) =>
      target?.type === "element"
        ? target.element.ownerDocument === document
        : target?.type === "item" &&
          lumine.workspace
            .paneForItem(target.item)
            ?.getContainer()
            ?.getWindow?.()
            ?.getDocument() === document;
    const target = belongsHere(this.previousFocus)
      ? this.previousFocus
      : this.previousFocusByDocument?.get(document);

    if (target?.type === "item") {
      const pane = lumine.workspace.paneForItem(target.item);
      if (pane && belongsHere(target)) {
        pane.activateItem(target.item);
        pane.activate();
        return true;
      }
    }

    if (target?.type === "element" && target.element.isConnected) {
      target.element.focus();
      if (document.activeElement === target.element) return true;
    }

    const workspaceElement = presentation?.getElement() ?? lumine.workspace.getElement();
    const fallbackPane =
      presentation?.getEditorContainer().getActivePane() ?? lumine.workspace.getActivePane();
    if (isTerminalModel(fallbackPane?.getActiveItem())) {
      // The workspace normally redirects focus to its active view. Keep it on
      // the workspace itself when the active view is the terminal we're leaving.
      const keepWorkspaceFocus = (event) => event.stopImmediatePropagation();
      workspaceElement?.addEventListener("focus", keepWorkspaceFocus, true);
      try {
        workspaceElement?.focus();
      } finally {
        workspaceElement?.removeEventListener("focus", keepWorkspaceFocus, true);
      }
    } else {
      workspaceElement?.focus();
    }
    return false;
  }

  static generateUri(params = {}) {
    return getUtilsModule().generateUri(params);
  }

  // SERVICES
  // ========

  static provideLauncher() {
    const owner = this.owner;
    return {
      id: "terminal",
      label: "Terminal",
      create: async ({ pane, signal } = {}) => {
        const checkCurrent = () => {
          signal?.throwIfAborted();
          if (!owner || owner.retired || this.owner !== owner || !this.activated) {
            throw new Error("Terminal is no longer active.");
          }
        };
        checkCurrent();
        const activeItem = pane?.getActiveItem();
        const cwd =
          activeItem?.cwd ??
          activeItem?.getPath?.() ??
          activeItem?.selectedPath ??
          lumine.project.getPaths()[0] ??
          require("node:os").homedir();
        const item = new (getTerminalModel())({
          uri: this.generateUri(cwd ? { cwd } : {}),
          terminals: owner.terminals,
        });
        try {
          await item.initializedPromise;
          checkCurrent();
          return item;
        } catch (error) {
          item.destroy();
          throw error;
        }
      },
    };
  }

  static consumeLauncher(service) {
    return this.consumeService(this.owner, "launcher", service);
  }

  static consumeOpenExternal(service) {
    return this.consumeService(this.owner, "openExternal", service);
  }

  static consumeMcpBridge(mcpBridge) {
    return this.consumeService(this.owner, "mcpBridge", mcpBridge);
  }

  static get treeViewSelection() {
    return this.owner?.treeSelection.current ?? null;
  }

  static consumeTreeViewSelection() {
    return new Disposable();
  }

  static consumeService(owner, key, payload) {
    if (!owner || owner.retired || this.owner !== owner || !this.activated) return new Disposable();
    const edges = owner.edges[key];
    const edge = { payload };
    edges.add(edge);
    const publish = servicePublishers[key];
    publish(payload);
    const lease = new Disposable(() => {
      if (!edges.delete(edge)) return;
      edge.payload = null;
      owner.subscriptions.remove(lease);
      if (!owner.retired && this.owner === owner)
        publish(Array.from(edges).at(-1)?.payload ?? null);
    });
    owner.subscriptions.add(lease);
    return lease;
  }

  static provideTerminal() {
    const owner = this.owner;
    const current = () => owner && !owner.retired && this.owner === owner && this.activated;
    return {
      run: (commands) => {
        if (!current()) return;
        return this.runCommands(commands);
      },
      open: () => {
        if (!current()) return;
        return this.openTerminal();
      },
    };
  }
}

module.exports = Terminal;
