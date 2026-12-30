const { CompositeDisposable, Disposable, Emitter } = require("lumine");

const path = require("path");
// Use Node's URL-parsing library because of greater tolerance of nonstandard
// protocols.
const { URL } = require("url");

const DEFAULT_TITLE = "Terminal";
const MODEL_KIND = Symbol.for("lumine.terminal.model-kind");

const ALLOWED_LOCATIONS = ["center", "bottom", "left", "right"];

// “Safe” signals to allow to be sent programmatically.

function isSafeSignal(signal) {
  return signal === "SIGTERM" || signal === "SIGQUIT" || signal === "SIGINT";
}

/**
 * The representation of a terminal in the Lumine workspace.
 */
class TerminalModel {
  get [MODEL_KIND]() {
    return "terminal";
  }

  static is(other) {
    return other instanceof TerminalModel;
  }

  static recalculateActive(terminals, active) {
    const allowHidden = require("./config").Config.get("behavior.activeTerminalLogic") === "all";
    const terminalsList = Array.from(terminals);
    terminalsList.sort((a, b) => {
      if (active && a === active) return -1;
      if (active && b === active) return 1;

      if (!allowHidden) {
        if (a.isVisible() && !b.isVisible()) return -1;
        if (b.isVisible() && !a.isVisible()) return 1;
      }

      return a.activeIndex - b.activeIndex;
    });

    for (const [index, term] of terminalsList.entries()) {
      term.setIndex(index);
    }
  }

  initialized = false;
  destroyed = false;
  cwd = undefined;
  emitter = new Emitter();

  element = undefined;
  pane = undefined;
  dock = undefined;

  #lastTitle;

  constructor(options) {
    let uri = options.uri;
    this.url = new URL(uri);
    this.sessionId = this.url.host;
    this.terminals = options.terminals;
    this.activeIndex = this.terminals.size;
    this.title = DEFAULT_TITLE;

    // What the opener asked for, which may well be a file: a terminal opened
    // from an editor's context menu carries that editor's path. `cwd` holds
    // only a directory, and only once initialization has resolved one — so
    // nothing reads a file path off this item in the meantime.
    this.requestedCwd = this.url.searchParams.get("cwd") ?? undefined;

    this.terminals.add(this);

    this.initializedPromise = this.initialize().then(() => {
      this.initialized = true;
    });
  }

  get uri() {
    return this.url.toString();
  }

  async getInitialCwd() {
    // Filesystem probing is only needed when a terminal model is opened. Keep
    // filesystem access out of the package bootstrap so registering the model,
    // deserializer and opener remains cheap.
    const fs = require("node:fs/promises");
    let cwd;

    // First, collect candidates for the `cwd`.
    if (this.requestedCwd) {
      // This terminal might've been declared with an explicit cwd.
      cwd = this.requestedCwd;
    } else {
      // Failing that, we may be in a project, and the user may want us to
      // consider the project root as the fallback cwd.
      //
      // But a project may have multiple roots! So instead of just arbitrarily
      // selecting the first root, we'll try to privilege the one related to an
      // active pane item.
      let previousActiveItem = lumine.workspace.getActivePaneItem();
      // A terminal has no `getPath` to ask, so take its working directory
      // directly. This is what makes a terminal opened from a terminal start
      // where that one is.
      if (TerminalModel.is(previousActiveItem)) {
        if (previousActiveItem.cwd) return previousActiveItem.cwd;
        cwd = undefined;
      } else {
        cwd = previousActiveItem?.getPath?.() ?? previousActiveItem?.selectedPath;
      }
      if (cwd) {
        let [dir] = lumine.project.relativizePath(cwd);
        if (dir) {
          // We can skip the verification step because we have some strong
          // indicators that this path truly does exist on the filesystem.
          return dir;
        }
      }
    }

    try {
      if (cwd) {
        // If we get this far, we think we have a valid cwd, but we should make
        // sure it exists on the filesystem.
        let stats = await fs.stat(cwd);
        if (stats.isDirectory()) return cwd;

        // Maybe it's the path to a file? Try its parent directory just to be
        // safe.
        cwd = path.dirname(cwd);
        let dirStats = await fs.stat(cwd);
        if (dirStats.isDirectory()) return cwd;
      }
    } catch {
      // Fail silently.
    }

    // We've struck out. Fall back to the first project root.
    cwd = lumine.project.getPaths()[0];

    return cwd;
  }

  async initialize() {
    this.setCwd(await this.getInitialCwd());
  }

  setCwd(newCwd) {
    if (this.destroyed) return false;
    if (newCwd !== undefined && (typeof newCwd !== "string" || !path.isAbsolute(newCwd))) {
      return false;
    }

    const changed = this.cwd !== newCwd;
    this.cwd = newCwd;
    // The requested directory can still be in the URI before initialization
    // resolves it, even if the live cwd stays undefined.
    const params = this.url.searchParams;
    if (params.get("cwd") !== (newCwd ?? null)) {
      const oldURI = this.uri;
      if (newCwd) params.set("cwd", newCwd);
      else params.delete("cwd");
      this.emitter.emit("did-change-uri", { oldURI, newURI: this.uri });
    }
    if (changed && !this.destroyed && this.cwd === newCwd) this.emitter.emit("did-change-metadata");
    return true;
  }

  serialize() {
    return {
      deserializer: "TerminalModel",
      version: "1.0.0",
      uri: this.uri,
    };
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.element?.destroy();
    this.terminals.delete(this);
    this.emitter.emit("did-destroy");
    this.emitter.dispose();
    lumine.commands.invalidateAvailability();
  }

  onDidDestroy(callback) {
    return this.destroyed ? new Disposable() : this.emitter.on("did-destroy", callback);
  }

  getMetadata({ signal } = {}) {
    signal?.throwIfAborted();
    if (this.destroyed) return [];
    return [
      {
        id: "terminal",
        title: "Terminal",
        rows: [
          { id: "title", label: "Title", value: this.title },
          { id: "cwd", label: "Working directory", value: this.cwd ?? null },
        ],
      },
    ];
  }

  onDidChangeMetadata(callback) {
    if (this.destroyed) return new Disposable();
    const invalidate = () => callback();
    const subscriptions = new CompositeDisposable(
      this.emitter.on("did-change-metadata", invalidate),
      this.onDidChangeTitle(invalidate),
    );
    subscriptions.add(this.onDidDestroy(() => subscriptions.dispose()));
    return subscriptions;
  }

  getTitle() {
    return this.title;
  }

  getElement() {
    return this.element;
  }

  didAttachToWindow(context) {
    const pane = lumine.workspace.paneForItem(this);
    if (pane && pane !== this.pane) this.moveToPane(pane);
    this.element?.didAttachToWindow(context);
  }

  prepareWindowChange(context) {
    return this.element?.prepareWindowChange(context);
  }

  didChangeWindow(context) {
    return this.element?.didChangeWindow(context);
  }

  cancelWindowChange(context) {
    return this.element?.cancelWindowChange(context);
  }

  getURI() {
    return this.uri;
  }

  onDidChangeURI(callback) {
    return this.destroyed ? new Disposable() : this.emitter.on("did-change-uri", callback);
  }

  getDefaultLocation() {
    return "center";
  }

  getAllowedLocations() {
    return ALLOWED_LOCATIONS;
  }

  getLongTitle() {
    if (this.title === DEFAULT_TITLE) {
      return DEFAULT_TITLE;
    }
    return `${DEFAULT_TITLE} (${this.title})`;
  }

  getIconName() {
    return "terminal";
  }

  // Pane-item methods this model deliberately does NOT implement. Every one of
  // them is feature-detected by its callers, and every one describes a document
  // — which a terminal is not. Implementing them anyway is how a terminal came
  // to claim things about itself that were not true:
  //
  // - `getPath` names the document an item displays. The tab bar shows it on
  //   hover and colours the tab by its git status, so a terminal opened from an
  //   editor's context menu claimed that editor's file as its own. What a
  //   terminal has is a working directory, and that is `cwd`.
  // - `getFileState` and `onDidChangeFileState` report a document's relationship
  //   with its backing file. The tab bar's dot is only one reader:
  //   `tabs:close-saved-tabs` skips any non-unmodified item, so borrowing the dot
  //   to mean “output you haven't seen” made a terminal survive that command
  //   depending on whether output happened to arrive while it was in the
  //   background.
  // - `shouldPromptToSave` and `save` offer to write the item to disk. There is
  //   nothing here to write.

  setElement(element) {
    this.element = element ?? undefined;
    this.element?.classList.toggle("tab-content-separated", Boolean(this.dock));
    this.emitter.emit("did-create-element", element);
  }

  onDidChangeTitle(callback) {
    return this.emitter.on("did-change-title", callback);
  }

  handleNewData() {
    this.pane ??= lumine.workspace.paneForItem(this) ?? undefined;

    if (this.title !== this.#lastTitle) {
      this.emitter.emit("did-change-title", this.getTitle());
    }

    this.#lastTitle = this.title;
  }

  isActive() {
    const activeLogic = require("./config").Config.get("behavior.activeTerminalLogic");
    return this.activeIndex === 0 && (this.isVisible() || activeLogic === "all");
  }

  isVisible() {
    if (!this.pane) return false;
    if (this.pane.getActiveItem() !== this) return false;
    if (!this.dock) return true;
    if (this.dock.isVisible()) return true;
    return false;
  }

  onDidCreateElement(callback) {
    return this.emitter.on("did-create-element", callback);
  }

  async waitForElement(timeoutMs = 2000) {
    if (this.element) return Promise.resolve(this.element);
    let promise = new Promise((resolve) => {
      let disposable = undefined;
      disposable = this.onDidCreateElement((elem) => {
        resolve(elem);
        disposable?.dispose();
      });
    });
    return await require("./utils").timeout(promise, timeoutMs);
  }

  moveToPane(pane) {
    this.pane = pane;
    let location = pane.getContainer().getLocation();
    switch (location) {
      case "left":
        this.dock = lumine.workspace.getLeftDock();
        break;
      case "right":
        this.dock = lumine.workspace.getRightDock();
        break;
      case "bottom":
        this.dock = lumine.workspace.getBottomDock();
        break;
      default:
        this.dock = undefined;
    }
    this.element?.classList.toggle("tab-content-separated", Boolean(this.dock));
  }

  async ready() {
    return await this.initializedPromise;
  }

  getSessionId() {
    return this.sessionId;
  }

  refitTerminal() {
    this.element?.refitTerminal();
  }

  async focusTerminal(double = false) {
    if (this.dock) {
      if (lumine.workspace.showDockItem(this, { focus: true }) !== this) return;
    } else {
      this.pane?.activateItem(this);
    }
    if (!this.element) {
      const ownerDocument = this.pane?.getElement?.()?.ownerDocument ?? document;
      const focused = ownerDocument.activeElement;
      try {
        await this.waitForElement();
      } catch {
        return;
      }
      if (this.destroyed || ownerDocument.activeElement !== focused) return;
    }
    this.element.focusTerminal(double);
  }

  exit() {
    this.pane?.destroyItem(this, true);
  }

  restartPtyProcess() {
    this.element?.restartPtyProcess();
  }

  getParams() {
    let result = {};
    let params = this.url.searchParams;
    for (let [key, value] of params.entries()) {
      result[key] = value;
    }
    return result;
  }

  // Make a new copy of this terminal. This is used whenever we split the
  // current pane item into a new container.
  copy({ signal } = {}) {
    signal?.throwIfAborted();
    return new TerminalModel({
      uri: require("./utils").generateUri(this.getParams()),
      terminals: this.terminals,
    });
  }

  getSelection() {
    let selection = this.element?.terminal?.getSelection();
    return selection;
  }

  /** Write text into the terminal. */
  paste(text) {
    if (!this.element?.pty || this.element.pty.destroyed) return false;
    this.element.pty.write(text);
    return true;
  }

  /** Select all text in the terminal. */
  selectAll() {
    this.element?.selectAll();
  }

  /**
   * Run a command.
   *
   * Like {@link paste}, except it inserts a carriage return at the end of the
   * input.
   */
  run(command) {
    if (!this.element?.pty || this.element.pty.destroyed) return false;
    this.element.pty.write(command + require("os").EOL.charAt(0));
    return true;
  }

  /** Clear the screen. */
  clear() {
    this.element?.clear();
  }

  /** Make this terminal the active terminal. */
  setActive() {
    TerminalModel.recalculateActive(this.terminals, this);
  }

  /** Recalculate the theme colors and font metadata. */
  updateTheme(palettes) {
    this.element?.updateTheme(palettes);
  }

  // Set a new `activeIndex` for this terminal. Don't use this; it's for
  // `recalculateActive`.
  setIndex(newIndex) {
    this.activeIndex = newIndex;
    this.emitter.emit("did-change-title", this.getTitle());
  }
}

module.exports = { isSafeSignal, TerminalModel };
