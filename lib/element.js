const fs = require("node:fs");
const { fileURLToPath } = require("url");

const { CompositeDisposable, Disposable } = require("lumine");
const { isSafeSignal } = require("./model");
const { Config, getDefaultShell } = require("./config");
const Logger = require("./log");

const { createLigaturesAddon, loadXtermRuntime } = require("./xterm-runtime");
const { loadWebglRenderer } = require("./webgl-renderer");
const { bindTerminalScrollbar } = require("./scrollbar-binding");

const FindPalette = require("./find-palette");
const { bindSearchLines } = require("./search-lines");
const { bindSearchHighlights } = require("./search-highlights");
const ShellIntegration = require("./shell-integration");
const TerminalRows = require("./terminal-rows");
const { resizeTerminal, cancelReflowCleanup } = require("./terminal-reflow");
const { ShellIntegrationAddon, getShellIntegrationInjection } = ShellIntegration;
const { LocalPathLinkProvider } = require("./link-detection/provider");
const { AltLinkController } = require("./link-detection/alt-link-controller");
const { bindTerminalWindow, resumeTerminalView } = require("./window-binding");
const {
  captureTerminalView,
  restoreTerminalView,
  releaseTerminalView,
} = require("./terminal-view-state");
const { suppressOscLinkUnderline } = require("./link-detection/osc-link-style");

const { Pty } = require("./pty");
const { flushRender, discardRenderCallbacks } = require("./xterm-render");
const { ResizeRepaint } = require("./resize-repaint");
const { TerminalOutput } = require("./terminal-output");
const { getLauncher, getMcpBridge, getOpenExternal, setMcpBridge } = require("./runtime-state");

const {
  isWindows,
  parseEnvConfigValue,
  timeout,
  willUseConPTY,
  windowsBuildNumber,
} = require("./utils");
const { getTheme } = require("./themes");
const EXTERNAL_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const WORKSPACE_PICKER_COMMANDS = new Set(["launcher:open", "launcher:new"]);
const NAVIGATION_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Tab",
]);

// Given a line height and a font size, attempts to adjust the line height so
// that it results in a pixel height that snaps to the nearest pixel (or
// sub-pixel, taking device pixel ratio into account).
//
// In theory, this would be needed for synchronization with Lumine, since the
// editor code does something similar. In practice, though, line height values
// seem to be applied differently in XTerm; a shared line-height value between
// the editor and the terminal window results in much taller lines in the
// terminal.
function clampLineHeight(lineHeight, fontSize, window = globalThis.window) {
  let lineHeightInPx = fontSize * lineHeight;
  let roundedScaledLineHeightInPx = Math.round(lineHeightInPx * window.devicePixelRatio);
  return roundedScaledLineHeightInPx / (fontSize * window.devicePixelRatio);
}

// Xterm owns its overlay and overview ruler. Share the editor's declared visual
// width; a native gutter measurement is zero for the custom overlay scrollbar.
const FALLBACK_SCROLLBAR_WIDTH = 10;
const MCP_ENV_KEYS = ["LUMINE_BRIDGE_HOST", "LUMINE_BRIDGE_PORT", "LUMINE_BRIDGE_TOKEN"];
const INHERITED_ENV_DENY_PREFIXES = [
  "ALACRITTY_",
  "ELECTRON_",
  "GHOSTTY_",
  "ITERM_",
  "KITTY_",
  "KONSOLE_",
  "TERM_",
  "VSCODE_",
  "VTE_",
  "WEZTERM_",
  "WT_",
];
const INHERITED_ENV_DENY_KEYS = new Set([
  "APPIMAGE",
  "COLORFGBG",
  "DESKTOP_STARTUP_ID",
  "GIO_LAUNCHED_DESKTOP_FILE",
  "GIO_LAUNCHED_DESKTOP_FILE_PID",
  "GNOME_TERMINAL_SCREEN",
  "GNOME_TERMINAL_SERVICE",
  "LC_TERMINAL",
  "LC_TERMINAL_VERSION",
  "ROXTERM_ID",
  "ROXTERM_NUM",
  "SSH_TTY",
  "STY",
  "TERMINAL_EMULATOR",
  "TERMINATOR_UUID",
  "TILIX_ID",
  "TILIX_SESSION",
  "TMUX",
  "TMUX_PANE",
  "WINDOW",
  "XDG_ACTIVATION_TOKEN",
  "XDG_STARTUP_ID",
]);
const APPIMAGE_ENV_KEYS = ["LD_LIBRARY_PATH", "ARGV0", "OWD", "APPDIR"];

function measureEditorScrollbarWidth(preferredHost) {
  const host = preferredHost?.isConnected ? preferredHost : lumine.workspace.getElement();
  const style = host.ownerDocument.defaultView.getComputedStyle(host);
  const width = parseFloat(
    style.getPropertyValue("--scrollbar-size-editor").trim() ||
      style.getPropertyValue("--scrollbar-size").trim(),
  );
  return Number.isFinite(width) ? Math.max(4, Math.min(40, width)) : FALLBACK_SCROLLBAR_WIDTH;
}

// Takes a DOM `KeyboardEvent` whose default was already prevented and creates
// a fresh event so we can re-propagate it upward. This allows certain key
// bindings and key sequences to keep working even if some of their events are
// swallowed by xterm.js.
function redispatchKeyboardEvent(originalEvent, targetElement) {
  let newEvent = new KeyboardEvent(originalEvent.type, {
    bubbles: true,
    cancelable: true,
    key: originalEvent.key,
    code: originalEvent.code,
    location: originalEvent.location,
    ctrlKey: originalEvent.ctrlKey,
    shiftKey: originalEvent.shiftKey,
    altKey: originalEvent.altKey,
    metaKey: originalEvent.metaKey,
    repeat: originalEvent.repeat,
    isComposing: originalEvent.isComposing,
  });

  targetElement.dispatchEvent(newEvent);
}

// `FitAddon#proposeDimensions` clamps its proposal to at least 2×1 — but the
// clamp is `Math.max`, which passes NaN through. A pane that is hidden or
// mid-collapse measures `auto`, `parseInt` turns that into NaN, and the
// proposal arrives as `{ cols: NaN, rows: NaN }`. Nothing downstream survives
// that: xterm quietly ignores it, but node-pty throws — and it throws inside
// the shared worker process, whose uncaught-exception handler exits, taking
// every terminal in the window with it. Every consumer checks the proposal
// with this before acting on it.
function isUsableGeometry(geometry) {
  return (
    Number.isInteger(geometry.cols) &&
    Number.isInteger(geometry.rows) &&
    geometry.cols > 0 &&
    geometry.rows > 0
  );
}

const RESET_TIMEOUT_MS = 500;

class TerminalElement extends HTMLElement {
  // Keep the historical static property for callers and tests, while storing
  // the value in a tiny module that the package entrypoint can use without
  // loading this xterm-heavy module.
  static get mcpBridge() {
    return getMcpBridge();
  }

  static set mcpBridge(value) {
    setMcpBridge(value);
  }

  model;
  terminal;
  pty;
  initialized = false;
  uid = undefined;

  subscriptions = new CompositeDisposable();
  #terminalSubscriptions = new CompositeDisposable();
  #scrollbarActivity;
  #scrollbarBinding;
  initializedPromise;
  findPalette;

  // Object that holds the various elements.
  div;

  #mainResizeObserver;
  #mainContentRect;
  #terminalIntersectionObserver;
  #dockVisibility;
  #terminalInitiallyVisible = false;
  #createdPromise;
  #restartingPromise;
  #destroyed = false;
  #fitAddon;
  #linkController;
  #searchAddon;
  #searchHighlights;
  #ligaturesAddon;
  #imageAddon;
  #webglRenderer;
  #shellIntegration;
  #shellIntegrationAddon;
  #prioritizedPrefixes = [];

  #restoringView = false;
  #liveFitTimer;
  #pendingPaintFit;
  #ptyResizeTimer = null;
  #initializeResolve;
  #initializeReject;
  // Non-null while a column rewrap has been applied recently; further width
  // changes defer until the size has been stable. See `#liveFit`.
  #colsSettleTimer = null;

  #repaint;
  #themeSignature;
  #rulerSignature;
  #output;
  #cancelReset;

  // A worker process started ahead of time by `#createTerminal`, waiting to be
  // told which shell to run. Cleared as soon as `restartPtyProcess` adopts it.
  #bootingPty;

  // Metadata about the PTY.
  #ptyMeta = {};

  // Whether the current session has already reported that its worker process
  // died. A worker that dies mid-launch reaches both the `onError` handler and
  // the `catch` around the launch, and the user needs to be told once.
  #hostErrorReported = false;

  static create() {
    return document.createElement("terminal-view");
  }

  static loadXtermRuntime() {
    return loadXtermRuntime();
  }

  async initialize(model) {
    // Xterm renders its own overlay; the workspace must not attach another one.
    this.setAttribute("data-scrollbar", "none");
    this.tabIndex = -1;
    this.model = model;
    this.model.setElement(this);

    this.div = {
      top: this.ownerDocument.createElement("div"),
      main: this.ownerDocument.createElement("div"),
      terminal: this.ownerDocument.createElement("div"),
      palette: this.ownerDocument.createElement("div"),
    };

    this.div.top.classList.add("terminal__top");
    this.div.main.classList.add("terminal__main");
    this.div.palette.classList.add("terminal__palette");
    this.div.terminal.classList.add("terminal__terminal");
    this.div.main.appendChild(this.div.terminal);

    this.appendChild(this.div.top);
    this.appendChild(this.div.palette);
    this.appendChild(this.div.main);
    this.startupView = lumine.views.createDockLoadingView({
      icon: model.getIconName(),
      message: "Starting terminal…",
    });
    this.div.main.appendChild(this.startupView);

    this.#resetReadiness();

    try {
      await this.model.ready();
      if (this.#destroyed) {
        return;
      }
      this.setAttribute("session-id", this.model.getSessionId());

      this.#startObservers();
      this.subscriptions.add(new Disposable(() => this.#stopObservers()));

      this.subscriptions.add(
        // A release can precede the first ResizeObserver delivery.
        lumine.workspace.onDidEndLayoutResize(() => this.#finishLayoutResize()),
        // Immediately apply new `fontSize` values when appropriate.
        lumine.config.onDidChange("editor.fontSize", ({ newValue }) => {
          if (!Config.get("appearance.useEditorFontSize")) return;
          if (!this.terminal) return;
          this.terminal.options.fontSize = newValue;
          this.refitTerminal();
        }),
        lumine.config.onDidChange("terminal.appearance.fontSize", ({ newValue }) => {
          if (Config.get("appearance.useEditorFontSize")) return;
          if (!this.terminal) return;
          this.terminal.options.fontSize = newValue;
          this.refitTerminal();
        }),
        lumine.config.onDidChange("terminal.xterm.scrollback", ({ newValue }) => {
          if (!this.terminal) return;
          this.terminal.options.scrollback = newValue;
        }),
        // Setting the limit lower than the images already held evicts down to
        // it synchronously, so this needs no separate flush.
        lumine.config.onDidChange("terminal.xterm.imageStorageLimit", ({ newValue }) => {
          if (this.#imageAddon) this.#imageAddon.storageLimit = newValue;
        }),
        lumine.config.observe("terminal.behavior.prioritizedCommands", (newValue) => {
          this.#prioritizedPrefixes = newValue;
        }),
      );
    } catch (error) {
      this.#initializeReject?.(error);
      this.startupView.remove();
      if (!this.#destroyed) {
        this.showNotification("Failed to initialize terminal", "error", {
          detail: error.message,
          force: true,
          restart: null,
        });
      }
      return;
    }
    this.initialized = true;
  }

  // Awaits initialization of the terminal. Resolves when a terminal is ready
  // to accept text.
  async ready() {
    return await this.initializedPromise;
  }

  #resetReadiness() {
    const readiness = Promise.withResolvers();
    this.initializedPromise = readiness.promise;
    this.initializedPromise.catch(() => {});
    this.#initializeResolve = readiness.resolve;
    this.#initializeReject = readiness.reject;
  }

  async #startTerminal() {
    this.div.main.appendChild(this.startupView);
    try {
      await this.createTerminal();
      this.#initializeResolve?.();
      if (!this.#destroyed && this.ownerDocument.activeElement === this) this.focus();
    } catch (error) {
      this.#initializeReject?.(error);
      if (!this.#destroyed) {
        this.showNotification("Failed to initialize terminal", "error", {
          detail: error.message,
          force: true,
          restart: () => {
            this.div.top.replaceChildren();
            this.#resetReadiness();
            return this.#startTerminal();
          },
        });
      }
    } finally {
      this.startupView.remove();
      this.#initializeResolve = null;
      this.#initializeReject = null;
    }
  }

  #startObservers() {
    this.#stopObservers();
    if (!this.div?.main) return;

    this.#mainResizeObserver = new this.ownerDocument.defaultView.ResizeObserver(
      (entries, observer) => {
        if (observer !== this.#mainResizeObserver || this.#destroyed) return;
        const previous = this.#mainContentRect;
        const { contentRect } = entries.at(-1);
        this.#mainContentRect = contentRect;
        clearTimeout(this.#ptyResizeTimer);
        if (!contentRect.width || !contentRect.height) return this.#suspendView();
        if (this.model.dock?.isContentVisible() === false) return;
        if (previous && (!previous.width || !previous.height) && this.#canFit()) {
          resumeTerminalView(this.terminal);
          if (lumine.workspace.isLayoutResizeActive()) this.#liveFit();
          else this.fitTerminal();
          this.flushXtermRender();
          if (this.#destroyed) return;
        } else if (this.#canFit() && lumine.workspace.isLayoutResizeActive()) {
          // A temporary width can permanently evict scrollback. Keep the
          // original wrap until release, even if the pointer pauses midway.
          clearTimeout(this.#colsSettleTimer);
          this.#colsSettleTimer = null;
          if (previous?.height !== contentRect.height || this.#resizeSettleInterval() === 0)
            this.#scheduleLiveFit();
          return;
        } else {
          this.#scheduleLiveFit();
        }
        this.#ptyResizeTimer = setTimeout(
          () => {
            if (!lumine.workspace.isLayoutResizeActive()) this.refitTerminal();
          },
          Math.max(this.#resizeSettleInterval(), 100),
        );
      },
    );
    this.#mainResizeObserver.observe(this.div.main);
    this.bindDock(this.model.dock);

    if (this.terminal || this.#terminalInitiallyVisible) return;
    this.#terminalIntersectionObserver = new this.ownerDocument.defaultView.IntersectionObserver(
      async (entries) => {
        let last = entries[entries.length - 1];
        if (last.intersectionRatio !== 1.0) return;
        const container = lumine.workspace.paneContainerForItem(this.model);
        if (container?.isContentVisible?.() === false) {
          this.bindDock(container);
          return;
        }
        this.#terminalInitiallyVisible = true;
        // Stop observing before yielding. Another delivery while creation is
        // waiting for the shell environment must not enqueue more work.
        this.#terminalIntersectionObserver?.disconnect();
        this.#terminalIntersectionObserver = null;
        await this.#startTerminal();
      },
      { root: this, threshold: 1.0 },
    );
    this.#terminalIntersectionObserver.observe(this.div.terminal);
  }

  #suspendView() {
    this.#cancelPendingFits();
    this.#linkController?.reset();
    // A quick return can precede the second half of a ConPTY repaint.
    if (!this.#repaint?.isIncomplete()) this.#endResizeSettleWindow();
  }

  // A collapsed dock keeps its content box, so ResizeObserver may never
  // report the hide or the reveal. Subscribe only to the current dock.
  bindDock(dock) {
    this.#dockVisibility?.dispose();
    this.#dockVisibility = undefined;
    if (!dock || !this.#mainResizeObserver || this.#destroyed) return;
    const subscription = dock.onDidChangeContentVisibility((visible) => {
      if (this.#dockVisibility !== subscription) return;
      if (!visible) return this.#suspendView();
      const observer = this.#terminalIntersectionObserver;
      if (observer) {
        observer.unobserve(this.div.terminal);
        observer.observe(this.div.terminal);
        return;
      }
      if (!this.#canFit() || this.model.pane?.getActiveItem() !== this.model) return;
      resumeTerminalView(this.terminal);
      if (lumine.workspace.isLayoutResizeActive()) this.#liveFit();
      else this.refitTerminal();
      this.flushXtermRender();
    });
    this.#dockVisibility = subscription;
  }

  #stopObservers() {
    this.#mainResizeObserver?.disconnect();
    this.#mainResizeObserver = null;
    this.#terminalIntersectionObserver?.disconnect();
    this.#terminalIntersectionObserver = null;
    this.#dockVisibility?.dispose();
    this.#dockVisibility = null;
    this.#cancelPendingFits();
  }

  #cancelPendingFits() {
    this.#cancelPaintFit();
    clearTimeout(this.#ptyResizeTimer);
    this.#ptyResizeTimer = null;
    clearTimeout(this.#liveFitTimer);
    this.#liveFitTimer = undefined;
    clearTimeout(this.#colsSettleTimer);
    this.#colsSettleTimer = null;
  }

  getModel() {
    return this.model;
  }

  didAttachToWindow({ document }) {
    if (this.presentationDocument === document) return;
    this.presentationDocument = document;
    if (this.terminal) {
      this.#linkController?.dispose();
      this.#endResizeSettleWindow();
      bindTerminalWindow(this.terminal, this.div.terminal);
      this.#bindScrollbarActivity();
      this.#linkController = new AltLinkController(this.terminal, this.div.terminal);
      this.refitTerminal();
    }
    if (this.initialized) this.#startObservers();
  }

  async prepareWindowChange() {
    await this.#createdPromise;
    const state = {
      inert: this.inert,
      terminal: this.terminal && captureTerminalView(this.terminal),
      dispose: () => {
        if (state.terminal) releaseTerminalView(state.terminal);
      },
    };
    this.inert = true;
    return state;
  }

  didChangeWindow({ state }) {
    try {
      this.didAttachToWindow({ document: this.ownerDocument });
      this.refitTerminal();
      if (this.terminal && state.terminal) this.#restoreView(state.terminal);
    } finally {
      this.#scrollbarActivity?.clear();
      this.inert = state.inert;
    }
  }

  cancelWindowChange({ state }) {
    try {
      if (this.terminal && state.terminal) this.#restoreView(state.terminal);
    } finally {
      this.#scrollbarActivity?.clear();
      this.inert = state.inert;
    }
  }

  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#initializeResolve?.();
    this.#initializeResolve = this.#initializeReject = null;
    this.#stopObservers();
    this.#endResizeSettleWindow();
    this.#cancelReset?.();
    this.#output?.dispose();
    this.#output = undefined;
    this.pty?.kill();
    this.#ptyMeta.running = false;
    // An element torn down between `#createTerminal` and `restartPtyProcess`
    // still has a worker booting for it, and nothing else will ever claim it.
    this.#bootingPty?.kill();
    this.#bootingPty = undefined;
    this.#disposeTerminal();
    this.subscriptions.dispose();
  }

  #disposeTerminal({ clear = false } = {}) {
    this.#cancelPaintFit();
    this.#linkController?.dispose();
    this.#linkController = undefined;
    this.#terminalSubscriptions.dispose();
    this.#terminalSubscriptions = new CompositeDisposable();
    this.#shellIntegration?.dispose();
    this.#shellIntegration = undefined;
    // xterm disposes its renderer before addons. The ligatures addon's
    // teardown deregisters a character joiner and requests a refresh, which
    // then runs against that missing renderer. Remove it while xterm is still
    // fully alive; its wrapped dispose also unregisters it from AddonManager.
    this.#ligaturesAddon?.dispose();
    this.#ligaturesAddon = undefined;
    // Same reasoning: the image addon holds decoded bitmaps and a renderer
    // hook, so release them while xterm is still whole.
    this.#imageAddon?.dispose();
    this.#imageAddon = undefined;
    cancelReflowCleanup(this.terminal);
    discardRenderCallbacks(this.terminal);
    try {
      this.terminal?.dispose();
    } finally {
      this.#webglRenderer?.dispose();
      this.#webglRenderer = undefined;
    }
    this.#shellIntegrationAddon = undefined;
    this.findPalette?.destroy();
    this.findPalette?.element?.remove();
    this.findPalette = undefined;
    this.#fitAddon = undefined;
    this.#searchAddon = undefined;
    this.#searchHighlights = undefined;
    if (clear) this.terminal = undefined;
  }

  scrollToPreviousCommand() {
    if (this.#shellIntegration) this.revealScrollbar();
    this.#shellIntegration?.scrollToPreviousCommand();
  }

  scrollToNextCommand() {
    if (this.#shellIntegration) this.revealScrollbar();
    this.#shellIntegration?.scrollToNextCommand();
  }

  revealScrollbar() {
    this.notifyUserInput();
    if (!this.#scrollbarBinding?.canScroll) return;
    this.#scrollbarActivity?.reveal();
  }

  #bindScrollbarActivity() {
    this.#disposeScrollbarActivity();
    this.#scrollbarActivity = lumine.scrollbars.createActivity(this, (active) =>
      this.classList.toggle("terminal--scrollbar-active", active),
    );
    this.#scrollbarBinding = bindTerminalScrollbar(this.terminal, this, (canScroll) => {
      if (!canScroll) this.#scrollbarActivity?.clear();
    });
  }

  #disposeScrollbarActivity() {
    this.#scrollbarBinding?.dispose();
    this.#scrollbarBinding = undefined;
    this.#scrollbarActivity?.dispose();
    this.#scrollbarActivity = undefined;
    this.classList.remove("terminal--scrollbar-active");
  }

  getShellCommand() {
    return Config.get("terminal.shell") || getDefaultShell();
  }

  getArgs() {
    let args = Config.get("terminal.args");
    if (!Array.isArray(args)) {
      throw new Error("Arguments must be an array");
    }
    return args;
  }

  getTerminalType() {
    return Config.get("terminal.terminalType");
  }

  // Whether this terminal wants a worker process of its own rather than the
  // one every other terminal shares. Read when the session is created, so
  // changing the setting only affects terminals opened afterwards.
  getPtyHostOptions() {
    return { dedicated: !Config.get("advanced.shareProcess") };
  }

  #shouldPrioritizeBinding(kb, ancestorChain) {
    // The workspace's content pickers remain available when xterm can encode
    // their shortcut as shell input. Other workspace editing commands retain
    // the normal terminal policy and the user's configured exceptions.
    // Terminal tabs in the editor use its close gesture. Dock terminals keep
    // Ctrl+W for the shell by default; Cmd+W on macOS can bubble normally.
    let matchesPrioritizedPrefix =
      WORKSPACE_PICKER_COMMANDS.has(kb.command) ||
      (kb.command === "core:close" &&
        lumine.workspace.paneContainerForItem(this.model) === lumine.workspace.getCenter()) ||
      this.#prioritizedPrefixes.some((prefix) => {
        if (prefix.endsWith(":")) return kb.command.startsWith(prefix);
        else return kb.command === prefix;
      });
    if (!matchesPrioritizedPrefix) return false;
    if (ancestorChain) {
      Logger.debug(
        "Considering binding",
        kb,
        "in the context of event target",
        ancestorChain[0],
        "and full ancestor chain:",
        ancestorChain,
      );

      // Weed out bindings that cannot apply within this DOM context. If this is
      // a valid binding for this context, our target (or one of its ancestors)
      // will match the given selector.
      //
      // Eventually, we won't need to do this manually, and will instead be able
      // to ask `lumine.keymaps` for this information.
      if (!ancestorChain.some((node) => node?.matches(kb.selector))) return false;

      Logger.log(
        "Prioritizing binding for command",
        kb.command,
        "because our DOM context matches the selector",
        kb.selector,
      );
    } else {
      // We don't have the DOM context to help us make this decision, so we'll
      // let this through on the strength of the command prefix matching.
      Logger.log(
        "Prioritizing binding for command",
        kb.command,
        "because it matches our whitelist of command prefixes",
      );
      return true;
    }
    return true;
  }

  // Returns `true` if, at the current moment, Lumine’s `KeymapManager` has at
  // least one pending keybinding that belongs to one of this package's commands.
  //
  // We use this to decide whether we should re-propagate a keyboard event that
  // xterm.js already swallowed. If we don't do this, `KeymapManager` gets
  // confused, especially since it'll still receive the `keyup` event for the key
  // the user just pressed.
  #keymapHasPendingPartialMatches() {
    // Undocumented
    let partialMatches = lumine.keymaps.pendingPartialMatches;
    if (!partialMatches) return false;
    return partialMatches.some((kb) => this.#shouldPrioritizeBinding(kb));
  }

  // Returns `true` if the given keyboard event matches at least one key binding
  // for this package.
  //
  // This is a heuristic that allows for certain exceptions to xterm.js's
  // aggressive management of keyboard events. Lots of keybindings have some sort
  // of obscure effect in a PTY, and that vastly constrains the set of bindings
  // that can reliably be used to bind to Lumine commands when the terminal has
  // focus. The way out of that is to register a custom keyboard handler so that
  // we get first dibs on handling any keyboard event.
  //
  // But that also means we've got to do the work to decide if a given keyboard
  // event _would_ trigger a Lumine keybinding… without actually triggering the
  // key binding!
  //
  // Ideally, more of this work will one day be performed by the `KeymapManager`
  // instance at `lumine.keymaps` — which would more easily let us give Lumine
  // keybindings _in general_ precedence over terminal bindings. But this is
  // enough to get us past the issue of this package not even being able to
  // trigger _some of its own commands_ when the terminal has focus.
  #keyboardEventMatchesKeybinding(event) {
    let keystroke = lumine.keymaps.keystrokeForKeyboardEvent(event);

    // The approach below finds candidates in isolation. This works well for
    // keybindings, but will not work for key sequences, since we're not
    // incorporating the `KeymapManager` state in this search. That's why the
    // approach in the function above still comes in handy.
    // Undocumented.
    let bindings = lumine.keymaps.findMatchCandidates([keystroke], []);
    Logger.debug("Looked for bindings that match", keystroke, "and found candidates:", bindings);

    if (bindings.exactMatchCandidates.length === 0) return false;

    // The matching bindings have not yet been checked to see if they apply in
    // this DOM context. So we'll build a list of elements starting with the
    // target element, then moving upward in the tree and adding each of its
    // element ancestors. We do this here in order to prevent duplicated work.
    let target = event.target;
    if (!target) return false;

    let ancestorChain = [];
    let node = target;
    while (node && node.matches) {
      ancestorChain.push(node);
      if (node.parentNode === this.ownerDocument) break;
      node = node.parentNode;
    }

    let result = bindings.exactMatchCandidates.some((kb) =>
      this.#shouldPrioritizeBinding(kb, ancestorChain),
    );

    if (result) {
      Logger.log(
        "Assuming control of keybinding:",
        keystroke,
        "because it matches at least one Lumine binding",
      );
    }
    return result;
  }

  // Ensures the given path exists and points to a valid directory on disk.
  async pathIsDirectory(filePath) {
    if (!filePath) return false;
    try {
      const stats = await fs.promises.stat(filePath);
      if (stats?.isDirectory()) return true;
    } catch {
      return false;
    }
    return false;
  }

  // Determines the proper `cwd` for this shell.
  async getCwd() {
    if (!this.model) return;
    let cwd = this.model.cwd;

    if (await this.pathIsDirectory(cwd)) {
      return cwd;
    }

    cwd = lumine.project.getPaths()[0];
    if (await this.pathIsDirectory(cwd)) {
      return cwd;
    }

    // If we get this far, the `cwd` on the model is invalid!
    if (this.model) {
      this.model.setCwd(undefined);
    }

    return undefined;
  }

  getEnv(mcpBridgePort = null) {
    let fallbackEnvRaw = Config.get("terminal.env.fallbackEnv") ?? "{}";
    let overrideEnvRaw = Config.get("terminal.env.overrideEnv") ?? "{}";
    let deleteEnv = Config.get("terminal.env.deleteEnv") ?? [];

    let fallbackEnv = parseEnvConfigValue(fallbackEnvRaw);
    let overrideEnv = parseEnvConfigValue(overrideEnvRaw);

    // Layer the generic environment first. Everything editor-specific is
    // removed below before Lumine advertises itself, and explicit user
    // settings remain the final authority.
    let env = { ...fallbackEnv, ...process.env };
    const inheritedFromAppImage = Object.hasOwn(env, "APPIMAGE");

    for (let key of Object.keys(env)) {
      if (
        INHERITED_ENV_DENY_KEYS.has(key) ||
        INHERITED_ENV_DENY_PREFIXES.some((prefix) => key.startsWith(prefix))
      ) {
        delete env[key];
      }
    }
    // AppImage prepends private runtime libraries and records launcher-only
    // paths. They are unsafe for arbitrary child programs even when APPIMAGE
    // itself is present with an empty value.
    if (inheritedFromAppImage) {
      for (let key of APPIMAGE_ENV_KEYS) delete env[key];
    }

    // Never inherit another editor window's bridge connection. The current
    // window contributes only its public port; authorization still happens in
    // lumine-mcp after the agent calls ConnectToLumine.
    for (let key of MCP_ENV_KEYS) {
      delete env[key];
    }
    if (Number.isInteger(mcpBridgePort) && mcpBridgePort >= 1024 && mcpBridgePort <= 65535) {
      env.LUMINE_BRIDGE_PORT = String(mcpBridgePort);
    }

    // Identify the terminal only after inherited terminal metadata has been
    // scrubbed. User overrides below may still deliberately replace these.
    env.COLORTERM = "truecolor";
    env.TERM_PROGRAM = "lumine";
    env.TERM_PROGRAM_VERSION = lumine.application.getVersion();

    Object.assign(env, overrideEnv);

    for (let key of deleteEnv) {
      delete env[key];
    }
    return env;
  }

  async getEnvForLaunch() {
    let mcpBridgePort = null;
    try {
      mcpBridgePort = await TerminalElement.mcpBridge?.getBridgePortWhenReady?.();
    } catch {
      // An optional integration must never prevent the user's shell from
      // opening. A later restart asks the provider again.
    }
    return this.getEnv(mcpBridgePort);
  }

  getEncoding() {
    return Config.get("terminal.encoding") ?? "utf8";
  }

  leaveOpenAfterExit() {
    return Config.get("behavior.leaveOpenAfterExit");
  }

  isPtyProcessRunning() {
    return Boolean(this.pty && !this.pty.destroyed && this.#ptyMeta.running);
  }

  getExtraXTermOptions() {
    let rawValue = Config.get("xterm.additionalOptions");
    let result = {};
    if (rawValue) {
      try {
        result = JSON.parse(rawValue);
      } catch {
        lumine.notifications.addError("Terminal: Invalid configuration", {
          description: `The value of **XTerm Configuration → Additional Options** is not valid JSON.`,
        });
        result = {};
      }
    }
    return result;
  }

  // XTerm derives its scrollbar width from `overviewRuler.width`, so we size the
  // ruler to match Lumine's editor scrollbar token.
  // No borders: they would draw marks at the top and bottom of the track. The
  // ruler still hosts the search-result markers.
  getOverviewRulerOptions() {
    return {
      showTopBorder: false,
      showBottomBorder: false,
      width: measureEditorScrollbarWidth(this),
    };
  }

  getXtermOptions() {
    let xtermOptions = {
      cursorBlink: false,
      // Full-screen terminal applications can paint cell backgrounds that
      // contrast poorly with a light theme's dark foreground. Let xterm
      // adjust those glyphs per cell to the WCAG AA contrast threshold.
      minimumContrastRatio: 4.5,
      scrollback: Config.get("xterm.scrollback"),
      overviewRuler: this.getOverviewRulerOptions(),
      ...this.getExtraXTermOptions(),
    };
    let fontFamilyKey = Config.get("appearance.useEditorFontFamily")
      ? "editor.fontFamily"
      : "terminal.appearance.fontFamily";
    let fontSizeKey = Config.get("appearance.useEditorFontSize")
      ? "editor.fontSize"
      : "terminal.appearance.fontSize";
    let lineHeightKey = Config.get("appearance.useEditorLineHeight")
      ? "editor.lineHeight"
      : "terminal.appearance.lineHeight";

    xtermOptions.fontFamily = lumine.config.get(fontFamilyKey);
    xtermOptions.fontSize = lumine.config.get(fontSizeKey);
    let originalLineHeight = lumine.config.get(lineHeightKey);
    if (xtermOptions.fontSize) {
      let adjustedLineHeight = clampLineHeight(
        originalLineHeight,
        xtermOptions.fontSize,
        this.ownerDocument.defaultView,
      );
      xtermOptions.lineHeight = adjustedLineHeight;
    }
    xtermOptions.theme = getTheme(this.ownerDocument.documentElement);

    if (isWindows()) {
      xtermOptions.windowsPty = {
        backend: willUseConPTY() ? "conpty" : "winpty",
        buildNumber: windowsBuildNumber(),
      };
    }

    return structuredClone(xtermOptions);
  }

  setMainBackgroundColor(theme = getTheme(this.ownerDocument.documentElement)) {
    // Keep xterm's effective background beside its viewport. Writing an
    // inherited property on the document restyles unrelated editors.
    const color = theme?.background ?? "#000000";
    this.style.backgroundColor = color;
    this.style.setProperty("--terminal-internal-operative-background-color", color);
  }

  #allowsLinkActivation(event) {
    return event?.altKey === true && event.button === 0;
  }

  // The single activation path for OSC 8 hyperlinks and plain-text URLs.
  async activateLink(event, uri) {
    let link;
    try {
      link = new URL(uri);
    } catch {
      return false;
    }

    if (link.protocol !== "file:") {
      if (!this.#allowsLinkActivation(event)) return false;
      if (!EXTERNAL_LINK_PROTOCOLS.has(link.protocol)) {
        lumine.notifications.addWarning("Terminal cannot open this link protocol.", {
          detail: link.protocol,
          persistent: true,
        });
        return false;
      }
      try {
        await lumine.shell.openExternal(link.href);
        return true;
      } catch (error) {
        lumine.notifications.addWarning("Terminal could not open the link.", {
          detail: error.message,
          persistent: true,
        });
        return false;
      }
    }

    // OSC 8 payloads are tool-controlled, so a hosted (`file://host/…`) or
    // otherwise malformed URI is possible; `fileURLToPath` throws on those,
    // and there is nothing to open.
    let linkPath;
    try {
      linkPath = fileURLToPath(link);
    } catch {
      return false;
    }

    // A path that no longer exists has nothing to handle either.
    if (!fs.existsSync(linkPath)) return false;

    return await this.activateLocalPathLink(event, linkPath, undefined, undefined, link.hash);
  }

  async activateLocalPathLink(event, targetPath, line, column, uriFragment) {
    if (!this.#allowsLinkActivation(event)) return false;
    if (event.shiftKey) {
      const openExternal = getOpenExternal();
      if (openExternal) {
        await openExternal.showInFolder(targetPath);
      } else {
        await lumine.shell.showItemInFolder(targetPath);
      }
      return true;
    }

    if (event.ctrlKey) {
      const openExternal = getOpenExternal();
      if (openExternal) {
        await openExternal.openExternal(targetPath);
      } else {
        await lumine.shell.openPath(targetPath);
      }
      return true;
    }

    const launcher = getLauncher();
    if (!launcher) return false;

    const { documentPane: pane } = lumine.workspace.resolveCommandContext(this);
    const options = { path: targetPath, pane };
    if (uriFragment) options.uriFragment = uriFragment;
    if (line !== undefined) {
      options.initialLine = Math.max(0, line - 1);
      options.initialColumn = Math.max(0, (column ?? 1) - 1);
    }
    await launcher.open(options);
    return true;
  }

  createTerminal() {
    if (this.#destroyed || this.terminal) return Promise.resolve();
    if (!this.#createdPromise) this.#createdPromise = this.#runCreateTerminal();
    return this.#createdPromise;
  }

  async #runCreateTerminal() {
    try {
      await this.#createTerminal();
    } finally {
      this.startupView.remove();
      this.#createdPromise = undefined;
    }
  }

  async #createTerminal() {
    if (this.#destroyed) return;
    // Create the terminal only once. In specs the element is created directly
    // and then attached, which makes the visibility observer fire a second
    // `createTerminal()` after the first has already finished; without this
    // guard that second call tears the pty down and respawns it, transiently
    // flipping `isPtyProcessRunning()` to false mid-spec. Restarts go through
    // `restartPtyProcess`, not here. (In the app the observer is the sole
    // caller and fires once, so this guard is never hit there.)
    if (this.terminal) return;
    this.setMainBackgroundColor();

    // Boot the PTY worker now, and do not wait for it. Building xterm and
    // laying it out takes about as long as the worker takes to start, and the
    // worker needs to know nothing about the shell to start — so run the two
    // side by side instead of one after the other. `restartPtyProcess` picks
    // this up below and tells it what to run. Without this the user watches an
    // empty terminal for the length of a whole Node startup before the shell's
    // first line appears.
    let bootingPty = new Pty(undefined, this.getPtyHostOptions());
    this.#bootingPty = bootingPty;

    try {
      await this.#finishCreatingTerminal();
    } catch (error) {
      // Until restart adopts this session it belongs only to creation. A
      // failed wait or xterm setup must not leave it attached to the host.
      if (this.#bootingPty === bootingPty) {
        this.#bootingPty = undefined;
        bootingPty.kill();
      }
      this.#disposeTerminal({ clear: true });
      throw error;
    }
  }

  async #finishCreatingTerminal() {
    // We don't want to start a terminal until the shell environment has been
    // loaded. Otherwise the shell may not inherit the right environment
    // variables.
    const [runtime] = await Promise.all([
      this.constructor.loadXtermRuntime(),
      this.waitForShellEnvironment(),
    ]);
    if (this.#destroyed) return;

    this.#initializeRenderer(runtime);
    await this.restartPtyProcess();
  }

  #initializeRenderer(runtime, options = this.getXtermOptions()) {
    const { Terminal: XTerminal, FitAddon, WebLinksAddon, SearchAddon, ImageAddon } = runtime;

    // The theme can change while the shell environment is loading.
    this.#themeSignature = JSON.stringify(options.theme);
    this.#rulerSignature = JSON.stringify(options.overviewRuler);
    this.setMainBackgroundColor(options.theme);
    this.terminal = new XTerminal({
      allowProposedApi: true,
      ...options,
      // Attached here rather than in `getXtermOptions()`: that method
      // `structuredClone`s its result, which throws on functions. Without a
      // handler xterm drops every non-http(s) OSC 8 link (so `file://`
      // hyperlinks from `ls --hyperlink` are not clickable at all) and
      // activates http(s) ones through a raw `confirm()` + `window.open()`,
      // bypassing the Alt guard. The arrow deliberately drops xterm's
      // third argument (the buffer range) — nothing here needs it.
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (event, uri) => this.activateLink(event, uri),
      },
    });
    this.#terminalSubscriptions.dispose();
    this.#terminalSubscriptions = new CompositeDisposable();

    this.#terminalSubscriptions.add(new Disposable(() => this.#disposeScrollbarActivity()));

    // This approach is useful when the last key of a would-be key sequence is
    // swallowed by xterm.js. It could be harmonized with the custom key event
    // handler below.
    this.#terminalSubscriptions.add(
      this.terminal.onKey((event) => {
        if (NAVIGATION_KEYS.has(event.domEvent.key)) this.revealScrollbar();
        // Take keys that were already handled by xterm.js and handle them again
        // in Lumine.
        //
        // It's hard to know exactly when to do this. If we _never_ do it,
        // certain keybindings just won't ever work when the terminal is fully
        // focused. If we _always_ do it, then every single keystroke the user
        // types in the terminal has the potential to both produce a character
        // (or action) in the terminal _and_ trigger a command in the workspace.
        //
        // Right now, we act very cautiously and only redispatch keyboard events
        // if we think that doing so might complete a pending match _related to
        // one of this package's commands_.
        if (this.#keymapHasPendingPartialMatches()) {
          redispatchKeyboardEvent(event.domEvent, this);
        }
      }),
    );

    const rows = new TerminalRows(this.terminal);
    this.#terminalSubscriptions.add(rows);
    this.#shellIntegration = new ShellIntegration(this.terminal, rows, {
      enabled: () => Config.get("shellIntegration.enabled"),
    });
    this.#shellIntegrationAddon = new ShellIntegrationAddon();
    this.terminal.loadAddon(this.#shellIntegrationAddon);
    this.#terminalSubscriptions.add(
      this.#shellIntegrationAddon.onDidStartPrompt(() => {
        if (Config.get("shellIntegration.enabled")) this.#shellIntegration?.startCommand();
      }),
      this.#shellIntegrationAddon.onDidFinishCommand((command) => {
        if (Config.get("shellIntegration.enabled")) {
          this.#shellIntegration?.finishCommand(command.exitCode);
        }
      }),
      this.#shellIntegrationAddon.onDidChangeCwd((cwd) => {
        if (Config.get("shellIntegration.enabled") && this.model?.setCwd(cwd)) {
          Logger.debug("Shell integration changed cwd:", cwd);
        }
      }),
    );

    this.#fitAddon = new FitAddon();
    this.terminal.loadAddon(this.#fitAddon);

    if (Config.get("xterm.webLinks")) {
      this.terminal.loadAddon(new WebLinksAddon((event, uri) => this.activateLink(event, uri)));
    }

    if (Config.get("xterm.localPathDetection")) {
      this.terminal.registerLinkProvider(
        new LocalPathLinkProvider(
          this.terminal,
          () => this.model?.cwd,
          (event, targetPath, line, column) =>
            this.activateLocalPathLink(event, targetPath, line, column),
        ),
      );
    }

    if (this.div) {
      this.#terminalSubscriptions.add(suppressOscLinkUnderline(this.terminal));
      // Wrap OSC 8, web and path providers before Linkifier can request its
      // first links; Alt reveals every kind before a link gesture activates it.
      this.#linkController = new AltLinkController(this.terminal, this.div.terminal);
      this.terminal.open(this.div.terminal);
      this.#bindScrollbarActivity();
      if (Config.get("xterm.webgl")) {
        this.#webglRenderer = loadWebglRenderer(this.terminal, runtime.WebglAddon);
      }
    }

    if (Config.get("xterm.images")) {
      // Loaded after `open()` so the addon hooks whichever renderer the WebGL
      // block above settled on. `enableSizeReports` is left at its default so
      // that the CSI 14/16/18 t reports an image-producing program uses to size
      // its output actually answer.
      this.#imageAddon = new ImageAddon({
        storageLimit: Config.get("xterm.imageStorageLimit"),
      });
      this.terminal.loadAddon(this.#imageAddon);
    }

    if (Config.get("xterm.ligatures")) {
      this.#ligaturesAddon = createLigaturesAddon(runtime.LigaturesAddon);
      this.terminal.loadAddon(this.#ligaturesAddon);
    }

    this.#searchAddon = new SearchAddon();
    this.terminal.loadAddon(this.#searchAddon);
    bindSearchLines(this.terminal, this.#searchAddon);
    this.#searchHighlights = bindSearchHighlights(this.terminal, this.#searchAddon, rows);

    // Attach a key event handler so that we get dibs on handling a given key
    // event before the terminal itself.
    this.terminal.attachCustomKeyEventHandler((event) => {
      Logger.log("Inspecting key", event.key, "with raw event:", event);
      const hasModifier = event.ctrlKey || event.altKey || event.metaKey;

      // Any event that would produce a character and does not have a
      // traditional modifier key should definitely be handled by the terminal.
      // This is an easy way to return quickly for the vast majority of key
      // events without even spending time consulting `KeymapManager`.
      if (!hasModifier && event.charCode) {
        Logger.debug(
          "This is a simple keyboard event that will produce a character, so we’ll let xterm.js handle it without checking for bindings that match!",
        );
        return true;
      }

      // Otherwise, let's see if this event would match any keybindings that
      // would trigger any commands defined by this package.
      if (this.#keyboardEventMatchesKeybinding(event)) {
        // It does, so it's worth preempting xterm.js's own key handling and
        // allow this event to bubble so Lumine can handle it.
        //
        // This means that a user can bind one of this package's commands to
        // (e.g.) `Ctrl+C` and shoot themselves in the foot, losing the ability
        // to send SIGINT. But that would be silly of them!
        Logger.warn("Bypassing xterm.js’s handling of this keyboard event!");
        return false;
      }

      // Everything that doesn't match any of this package's keybindings at
      // least gets a chance at being handled by xterm.js. Anything that fails
      // to get handled will bubble up and be handled by Lumine anyway.
      if (
        event.type === "keydown" &&
        event.shiftKey &&
        (event.key === "PageUp" || event.key === "PageDown")
      )
        this.revealScrollbar();
      return true;
    });

    this.findPalette = new FindPalette(this.#searchAddon, {
      onDidNavigate: () => this.revealScrollbar(),
    });

    if (this.div) {
      this.div.palette.appendChild(this.findPalette.element);
    }

    this.#ptyMeta.cols = 80;
    this.#ptyMeta.rows = 25;

    this.refitTerminal();

    this.#ptyMeta.running = false;

    this.#terminalSubscriptions.add(
      // When the terminal receives input, send it to the PTY.
      this.terminal.onData((data) => {
        if (this.isPtyProcessRunning()) {
          this.pty.write(data);
        }
      }),

      // When the user selects text, we might want to automatically copy it to
      // the clipboard.
      this.terminal.onSelectionChange(() => {
        // Restoring an existing range after reflow must not recopy the
        // scrollback or overwrite a newer clipboard value.
        if (this.#restoringView || !this.terminal?.hasSelection()) return;
        if (!Config.get("behavior.copyTextOnSelect")) return;

        let text = this.terminal.getSelection();
        if (!text) return;

        let rawLines = text.split(/\r?\n/g);
        let lines = rawLines.map((line) => line.replace(/\s/g, " ").trimRight());
        text = lines.join("\n");
        lumine.clipboard.write(text);
      }),
    );
  }

  async waitForShellEnvironment(timeoutMs = 5000) {
    let promise = lumine.runtime.whenShellEnvironmentLoaded();
    if (timeoutMs > 0) {
      // We might want this not to error on timeout, but to just grow impatient
      // and proceed, since it's not necessarily catastrophic if the shell
      // environment doesn't load.
      return await timeout(promise, timeoutMs, { tag: "waitForShellEnvironment" });
    } else {
      return await promise;
    }
  }

  updateTheme(palettes) {
    if (!this.terminal) return;
    // A theme notification covers every terminal. Read the shared root
    // palette once per document, but keep the scrollbar width per view.
    const root = this.ownerDocument.documentElement;
    const theme = palettes?.get(root) ?? getTheme(root);
    palettes?.set(root, theme);
    const ruler = this.getOverviewRulerOptions();
    const themeSignature = JSON.stringify(theme);
    const rulerSignature = JSON.stringify(ruler);
    const colorsChanged = themeSignature !== this.#themeSignature;
    const widthChanged = rulerSignature !== this.#rulerSignature;
    if (!colorsChanged && !widthChanged) return;
    this.#repaint?.release();
    if (colorsChanged) {
      this.#themeSignature = themeSignature;
      this.setMainBackgroundColor(theme);
      this.terminal.options.theme = { ...theme };
    }
    if (widthChanged) {
      this.#rulerSignature = rulerSignature;
      this.terminal.options.overviewRuler = ruler;
      this.refitTerminal();
    }
    this.flushXtermRender();
  }

  // xterm deliberately coalesces public `refresh` calls onto an animation
  // frame. During a theme View Transition that frame is too late: the browser
  // captures the new state as soon as the update callback settles. Flush the
  // pinned xterm render debouncer now so its canvas contains the new palette.
  flushXtermRender() {
    this.#searchHighlights?.flush();
    flushRender(this.terminal, this.ownerDocument.defaultView);
  }

  async showFind(prefilledText) {
    if (!this.terminal || !this.findPalette) return false;
    await this.findPalette.show(prefilledText);
    return true;
  }

  toggleFind() {
    if (!this.terminal || !this.findPalette) return false;
    this.findPalette.toggle();
    return true;
  }

  hideFind() {
    if (!this.terminal || !this.findPalette) return false;
    this.findPalette.hide();
    this.terminal?.focus();
    return true;
  }

  findNext() {
    if (!this.terminal || !this.findPalette) return false;
    this.findPalette.findNext();
    return true;
  }

  findPrevious() {
    if (!this.terminal || !this.findPalette) return false;
    this.findPalette.findPrevious();
    return true;
  }

  showNotification(
    message,
    infoType,
    {
      detail,
      restartButtonText = "Restart",
      force = false,
      restart = () => this.restartPtyProcess(),
    } = {},
  ) {
    if (!Config.get("behavior.showNotifications") && !force) return;
    let messageElement = this.ownerDocument.createElement("div");
    messageElement.classList.add(`terminal__notification--${infoType}`);
    messageElement.appendChild(this.ownerDocument.createTextNode(message));
    if (detail != null) {
      const detailElement = this.ownerDocument.createElement("div");
      detailElement.className = "terminal__notification-detail";
      detailElement.textContent = String(detail);
      messageElement.appendChild(detailElement);
    }
    if (restart) {
      const restartButton = this.ownerDocument.createElement("button");
      restartButton.textContent = restartButtonText;
      restartButton.addEventListener(
        "click",
        () => {
          if (this.ownerDocument.activeElement === restartButton) {
            super.focus({ preventScroll: true });
          }
          restart();
        },
        { passive: true },
      );
      restartButton.classList.add("btn", `btn-${infoType}`, "terminal__btn-restart");
      messageElement.appendChild(restartButton);
    }

    if (this.div) {
      this.div.top.replaceChildren();
      this.div.top.appendChild(messageElement);
    }

    const options = detail == null ? undefined : { detail };
    switch (infoType) {
      case "success":
        lumine.notifications.addSuccess(message, options);
        break;
      case "error":
        lumine.notifications.addError(message, options);
        break;
      case "warning":
        lumine.notifications.addWarning(message, options);
        break;
      case "info":
        lumine.notifications.addInfo(message, options);
        break;
      default:
        throw new Error(`Unknown notification type: ${infoType}`);
    }
  }

  restartPtyProcess() {
    if (this.#destroyed) return Promise.resolve();
    if (!this.#restartingPromise) this.#restartingPromise = this.#runRestartPtyProcess();
    return this.#restartingPromise;
  }

  async #runRestartPtyProcess() {
    try {
      await this.#restartPtyProcess();
    } finally {
      this.#restartingPromise = undefined;
    }
  }

  async #resetRenderer() {
    // reset() does not cancel writes already accepted by xterm. Cancel any
    // unfinished escape sequence and queue a full reset behind those writes.
    // Until the parser reaches it, old replies must not reach a new PTY.
    const reset = Promise.withResolvers();
    this.#cancelReset = () => reset.resolve(false);
    const timer = setTimeout(this.#cancelReset, RESET_TIMEOUT_MS);
    try {
      this.terminal.write("\x18\x1bc", () => reset.resolve(true));
      if ((await reset.promise) || this.#destroyed) return;
    } finally {
      clearTimeout(timer);
      this.#cancelReset = undefined;
    }

    // An asynchronous parser handler can stall indefinitely. Replace only
    // the renderer, leaving the element, observers and launch route intact.
    const runtime = await this.constructor.loadXtermRuntime();
    if (this.#destroyed) return;
    const { options, cols, rows } = this.terminal;
    const focused = this.contains(this.ownerDocument.activeElement);
    const settings = { ...options, cols, rows };
    this.#disposeTerminal({ clear: true });
    this.#initializeRenderer(runtime, settings);
    if (focused) this.focus();
  }

  async #restartPtyProcess() {
    if (this.#destroyed) return;
    // Drop ownership before awaiting launch inputs. Even callbacks already
    // queued by the previous session can no longer target this presentation.
    const previous = this.pty;
    this.pty = undefined;
    this.#ptyMeta.running = false;
    previous?.kill();
    this.#cancelPaintFit();
    this.#endResizeSettleWindow();

    let cwd = await this.getCwd();
    if (this.#destroyed) return;

    if (this.#output) {
      this.#output.dispose();
      this.#output = undefined;
      await this.#resetRenderer();
      if (this.#destroyed) return;
    } else {
      this.terminal?.reset();
    }

    this.#ptyMeta.options ??= {};
    let command = this.getShellCommand();
    let args = this.getArgs();

    let name = this.getTerminalType();
    let env = await this.getEnvForLaunch();
    if (this.#destroyed) return;
    let integration = await getShellIntegrationInjection(command, args, env);
    if (this.#destroyed) return;
    if (integration.enabled) {
      args = integration.injection.args;
      env = { ...env, ...integration.injection.env };
      this.#shellIntegrationAddon?.setNonce(integration.injection.env.LUMINE_TERMINAL_NONCE);
      Logger.debug("Injected shell integration for:", command, args);
    } else {
      this.#shellIntegrationAddon?.setNonce(undefined);
      Logger.debug("Did not inject shell integration:", integration.reason);
    }
    this.#ptyMeta.command = command;
    this.#ptyMeta.args = args;
    let encoding = this.getEncoding();

    this.#ptyMeta.options = { name, cwd, env };
    if (isWindows()) {
      // Use the newer ConPTY that ships with node-pty, as VS Code does. The
      // Windows inbox ConPTY can reject ENABLE_VIRTUAL_TERMINAL_INPUT for a
      // child process, which prevents applications such as Codex from asking
      // xterm for its foreground/background colors. It also forwards extra
      // cursor visibility transitions while a full-screen application draws.
      this.#ptyMeta.options.useConptyDll = true;
    }

    if (encoding && this.#ptyMeta.options) {
      // Only set encoding if there's an actual encoding to set.
      this.#ptyMeta.options.encoding = encoding;
    }

    // Spawn the shell at the size the terminal already is. Left unset, node-pty
    // picks 80x30, so the shell writes its first output at the wrong width and
    // the refit below makes conpty reflow what it just printed — which is
    // visible as the text flickering the instant it appears. `proposeDimensions`
    // measures the container directly, so it is right from the first call.
    const geometry = this.#measureGeometry();
    this.#ptyMeta.options.cols = geometry?.cols || previous?.cols;
    this.#ptyMeta.options.rows = geometry?.rows || previous?.rows;
    // Record what the shell was spawned at, so the first refit recognises that
    // the geometry has not changed and does not resize it needlessly.
    this.#ptyMeta.cols = this.#ptyMeta.options.cols;
    this.#ptyMeta.rows = this.#ptyMeta.options.rows;

    this.#hostErrorReported = false;

    let launchedPty;
    try {
      let shell = {
        file: this.#ptyMeta.command ?? "",
        args: this.#ptyMeta.args,
        options: this.#ptyMeta.options,
      };
      // Adopt the worker `#createTerminal` started, if this is the first run
      // and it is still waiting. A restart always gets a fresh one.
      launchedPty = this.#bootingPty ?? new Pty(undefined, this.getPtyHostOptions());
      this.#bootingPty = undefined;
      this.pty = launchedPty;
      this.#output = new TerminalOutput(this.terminal, launchedPty);
      this.uid = launchedPty.id;
      if (launchedPty.process) {
        launchedPty.onData((data) => {
          if (this.#destroyed || this.pty !== launchedPty) return;
          if (!this.terminal || !this.model) return;
          // Whenever we receive data, check for an updated title.
          if (!isWindows() && launchedPty.title) {
            this.model.title = launchedPty.title;
          }
          this.#writeToTerminal(data);
          if (!this.#destroyed && this.pty === launchedPty) this.model.handleNewData();
        });

        // Handle the PTY exiting on its own, like if the user runs `exit` or
        // `logout`.
        launchedPty.onExit((exitCode) => {
          if (this.#destroyed || this.pty !== launchedPty) return;
          if (!this.terminal || !this.model) return;
          this.#ptyMeta.running = false;
          if (!this.leaveOpenAfterExit()) {
            this.model.exit();
          } else {
            this.#writeToTerminal(`[Exited with code ${exitCode}]`);
          }
        });

        // Handle the worker process behind this session dying — a crash inside
        // `node-pty`, or the worker's own uncaught-exception handler. `onExit`
        // cannot cover this: it reports a shell that exited through the worker,
        // which a worker that is gone can no longer tell us about. The shell is
        // not restarted here; a crash loop would then be invisible, and the
        // scrollback of the session that died is worth keeping on screen.
        launchedPty.onError((error) => {
          if (this.#destroyed || this.pty !== launchedPty) return;
          if (this.#hostErrorReported) return;
          this.#hostErrorReported = true;
          this.#ptyMeta.running = false;
          this.showNotification("Terminal process stopped unexpectedly", "error", {
            detail: `Command: ${this.#ptyMeta.command}\n\n${error.message}`,
            force: true,
          });
          if (this.leaveOpenAfterExit()) {
            this.#writeToTerminal(`\r\n[${error.message}]\r\n`);
          }
        });

        // Only now that both handlers are attached does the shell get to run,
        // so nothing it prints can arrive before there is somewhere to put it.
        const launched = launchedPty.launch(shell);
        const booted = launchedPty.booted().then(() => {
          if (this.#destroyed || this.pty !== launchedPty || launchedPty.destroyed) return;
          this.#ptyMeta.running = true;
          this.refitTerminal();
          this.div?.top.replaceChildren();
        });
        // Both waits can fail together when the worker dies during boot.
        await Promise.all([launched, booted]);
        if (this.#destroyed || this.pty !== launchedPty || launchedPty.destroyed) {
          launchedPty.kill();
          return;
        }
        this.refitTerminal();
        if (this.ownerDocument.activeElement === this) this.focus();
      }
    } catch (error) {
      // An early shell exit or deliberate close is already handled by its owner.
      const closed = launchedPty?.destroyed && !launchedPty.error;
      if (!closed && !this.#hostErrorReported && !this.#destroyed) {
        this.showNotification("Failed to start terminal", "error", {
          detail: `Command: ${this.#ptyMeta.command}\n\n${error.message}`,
          force: true,
        });
      }
      launchedPty?.kill();
      if (this.pty === launchedPty) this.pty = undefined;
      this.#ptyMeta.running = false;
    }
  }

  notifyUserInput() {
    this.#repaint?.interact();
  }

  clear() {
    this.#endResizeSettleWindow();
    this.terminal?.clear();
  }

  sendSignal(signal) {
    if (!isSafeSignal(signal)) {
      Logger.warn("Refusing to send unsafe signal:", signal);
      return false;
    }
    if (!this.terminal) {
      Logger.warn("Cannot send a signal without a terminal");
      return false;
    }
    if (!this.pty) {
      Logger.warn("Cannot send a signal without a PTY");
      return false;
    }

    switch (signal) {
      case "SIGTERM":
        this.destroy();
        return true;
      case "SIGINT":
        this.notifyUserInput();
        this.pty.write("\x03");
        return true;
      case "SIGQUIT":
        this.notifyUserInput();
        this.pty.write("\x1c");
        return true;
      default:
        return false;
    }
  }

  refitTerminal() {
    this.#applyFit(false);
  }

  // The release coordinates may still be waiting for ResizeObserver. Read
  // the final box once and publish it to the renderer and shell together.
  #finishLayoutResize() {
    if (this.#destroyed || !this.#canFit() || lumine.workspace.isLayoutResizeActive()) return;
    this.#cancelPendingFits();
    this.#applyFit(true);
  }

  #applyFit(flush) {
    const geometry = this.#measureGeometry();
    if (!geometry) return;
    const terminal = this.terminal;
    if (this.#canFit()) {
      clearTimeout(this.#colsSettleTimer);
      this.#colsSettleTimer = null;
      const changed = this.#resizeRenderer(geometry, true);
      if (this.#pendingPaintFit || this.#destroyed || this.terminal !== terminal) return;
      // An animation session can end inside rAF, after xterm's usual paint slot.
      if (flush && changed) this.flushXtermRender();
      // A render listener can start another gesture, refit or close the tab.
      if (
        this.#destroyed ||
        this.terminal !== terminal ||
        terminal.cols !== geometry.cols ||
        terminal.rows !== geometry.rows ||
        (flush && lumine.workspace.isLayoutResizeActive())
      )
        return;
    }
    this.#resizePty(geometry);
  }

  // Zero opts into live wrapping. Outside an explicit workspace session,
  // use the configured quiet period for native window resizes.
  #resizeSettleInterval() {
    return lumine.config.get("editor.softWrapDebounceInterval") ?? 100;
  }

  // Coalesces live fits to one per frame, and runs the fit as a TASK. That
  // timing is deliberate: resizing xterm clears its canvas immediately but
  // draws again on the next animation frame, so a fit from inside the
  // rendering phase — a ResizeObserver or rAF callback — would paint one
  // cleared frame before the redraw lands. From a task, the clear and the
  // redraw reach the same paint.
  #scheduleLiveFit() {
    if (this.#liveFitTimer != null) return;
    this.#liveFitTimer = setTimeout(() => {
      this.#liveFitTimer = undefined;
      this.#liveFit();
    }, 0);
  }

  // The per-frame resize path. Rows always track the container — that keeps
  // the prompt glued to the pane edge, and adding or removing rows is cheap.
  // For native window resizes, apply the first column change immediately
  // and coalesce the rest. Workspace drags and animations have a known end.
  #liveFit() {
    if (!this.#canFit()) return;
    const geometry = this.#measureGeometry();
    if (!geometry) return;
    let cols = geometry.cols;
    let interval = this.#resizeSettleInterval();
    if (interval > 0 && lumine.workspace.isLayoutResizeActive()) {
      cols = this.terminal.cols;
    } else if (cols !== this.terminal.cols && interval > 0) {
      if (this.#colsSettleTimer) {
        // The width is still changing: keep the current wrap and try again
        // once it has been stable for the interval.
        clearTimeout(this.#colsSettleTimer);
        this.#colsSettleTimer = setTimeout(() => {
          this.#colsSettleTimer = null;
          this.#liveFit();
        }, interval);
        cols = this.terminal.cols;
      } else {
        // Leading edge: apply this rewrap now and open the settling window.
        this.#colsSettleTimer = setTimeout(() => {
          this.#colsSettleTimer = null;
        }, interval);
      }
    }
    this.#resizeRenderer({ cols, rows: geometry.rows });
  }

  #resizeRenderer({ cols, rows }, publish = false) {
    if (cols === this.terminal.cols && rows === this.terminal.rows) {
      this.#cancelPaintFit();
      return false;
    }
    if (this.#paintBlocked()) {
      this.#waitForPaint(publish);
      return false;
    }
    this.#cancelPaintFit();
    // A real resize clears the WebGL canvas. Never hold its first redraw.
    this.#repaint?.release();
    this.preserveViewDuringResize(() => resizeTerminal(this.terminal, cols, rows), cols);
    return true;
  }

  #paintBlocked() {
    return this.terminal.modes.synchronizedOutputMode || this.#repaint?.isIncomplete();
  }

  // Resizing clears the canvas. Keep the last complete frame through a
  // DEC 2026 update or a split erase/repaint, including their timeouts.
  #waitForPaint(publish) {
    if (this.#pendingPaintFit) {
      this.#pendingPaintFit.publish ||= publish;
      return;
    }
    const terminal = this.terminal;
    const pending = (this.#pendingPaintFit = { publish, subscriptions: new CompositeDisposable() });
    const resume = () => {
      queueMicrotask(() => {
        if (this.#pendingPaintFit !== pending || this.#paintBlocked()) return;
        this.#cancelPaintFit();
        // Keep a live fit renderer-only until the normal PTY settling timer.
        if (pending.publish) this.#finishLayoutResize();
        else if (this.#canFit()) {
          if (lumine.workspace.isLayoutResizeActive()) this.#liveFit();
          else this.fitTerminal();
          this.flushXtermRender();
        }
      });
    };
    pending.subscriptions.add(terminal.onWriteParsed(resume), terminal.onRender(resume));
    terminal.refresh(0, terminal.rows - 1);
  }

  #cancelPaintFit() {
    this.#pendingPaintFit?.subscriptions.dispose();
    this.#pendingPaintFit = undefined;
  }

  #canFit() {
    return Boolean(
      this.terminal &&
      this.#fitAddon &&
      this.#terminalInitiallyVisible &&
      this.model.dock?.isContentVisible() !== false &&
      this.#mainContentRect?.width &&
      this.#mainContentRect.height,
    );
  }

  // The fit addon rounds a zero-sized host up to a valid 2 × 1 geometry.
  // A tab can lose its layout box before the queued resize callback runs.
  // A temporary collapse must not rewrap the scrollback or the shell.
  #hasViewport() {
    return this.div.terminal.clientWidth > 0 && this.div.terminal.clientHeight > 0;
  }

  // Fit xterm to the container immediately on both axes. The full-refit path:
  // font changes, shell launch, and anything else that wants the final
  // geometry right away rather than the live-resize settling above.
  fitTerminal() {
    if (!this.#canFit()) return;
    const geometry = this.#measureGeometry();
    if (geometry) this.#resizeRenderer(geometry);
  }

  #restoreView(state) {
    const restoring = this.#restoringView;
    this.#restoringView = true;
    try {
      return restoreTerminalView(this.terminal, state);
    } finally {
      this.#restoringView = restoring;
    }
  }

  preserveViewDuringResize(resize, cols) {
    const terminal = this.terminal;
    const state = captureTerminalView(terminal, cols);
    const search = this.#searchHighlights?.captureSelection();
    try {
      resize();
      if (!this.#destroyed && this.terminal === terminal) {
        if (this.#restoreView(state)) search?.selectionRestored();
      }
    } finally {
      releaseTerminalView(state);
    }
  }

  #measureGeometry() {
    if (
      !this.terminal ||
      !this.#fitAddon ||
      this.model.dock?.isContentVisible() === false ||
      !this.#hasViewport()
    )
      return;
    const geometry = this.#fitAddon.proposeDimensions();
    if (geometry && isUsableGeometry(geometry)) return geometry;
  }

  resizePtyToTerminal() {
    if (!this.isPtyProcessRunning()) return;
    const geometry = this.#measureGeometry();
    if (geometry) this.#resizePty(geometry);
  }

  #resizePty(geometry) {
    if (!this.isPtyProcessRunning()) return;
    // Only resize when the geometry actually changed. ConPTY repaints its
    // whole screen buffer on every resize, so a redundant one re-emits
    // whatever the shell has printed so far — which is what made an opening
    // terminal show its banner twice, the second copy starting mid-word, and
    // the text jump around before settling. This guard was here originally and
    // was dropped because resizing redundantly "gave better results"; it did,
    // but only because the shell was being spawned at the wrong size and
    // needed correcting. It is spawned at the right size now.
    if (geometry.cols === this.#ptyMeta.cols && geometry.rows === this.#ptyMeta.rows) {
      return;
    }
    this.#beginResizeSettleWindow();
    this.pty.resize(geometry.cols, geometry.rows);
    this.#ptyMeta.cols = geometry.cols;
    this.#ptyMeta.rows = geometry.rows;
  }

  #writeToTerminal(data) {
    const output = this.#output;
    this.#repaint?.beforeWrite();
    // A render listener can tear down the session during the flush.
    if (this.#output === output) output.write(data);
  }

  #beginResizeSettleWindow() {
    if (this.#repaint) return this.#repaint.restart();
    this.#freezeScrollbar();
    this.#repaint = new ResizeRepaint(this, this.#output, () => this.#endResizeSettleWindow());
  }

  #endResizeSettleWindow() {
    if (!this.#repaint) return;
    this.#repaint.dispose();
    this.#repaint = undefined;
    this.classList.remove("terminal--resize-settling");
    this.#scrollbarBinding?.refresh();
  }

  // Pin the scrollbar thumb at its current inline geometry for the duration
  // of the settle window. The stylesheet applies these variables with
  // `!important` while the class is set, which outweighs the inline styles
  // xterm keeps writing underneath.
  #freezeScrollbar() {
    // Both spellings, for the reason `styles/terminal.css` gives at length:
    // xterm 6.1 prefixes these class names and our range is a caret.
    let slider = this.querySelector(
      ".xterm-scrollable-element .scrollbar.vertical > .slider, .xterm-scrollable-element .xterm-scrollbar.xterm-vertical > .xterm-slider",
    );
    if (!slider?.style.height) return;
    // Keep the snapshot on the thumb. Publishing it on the terminal makes
    // every output row inherit two changing dimensions during a resize.
    slider.style.setProperty("--terminal-frozen-slider-height", slider.style.height);
    slider.style.setProperty("--terminal-frozen-slider-top", slider.style.top || "0px");
    this.classList.add("terminal--resize-settling");
  }

  focus(options) {
    if (this.terminal && this.isPtyProcessRunning()) return this.terminal.focus();
    return super.focus(options);
  }

  async focusTerminal(double = false) {
    if (this.#destroyed) return;
    super.focus({ preventScroll: true });
    try {
      await this.ready();
    } catch {
      return;
    }
    if (this.#destroyed || !this.terminal || !this.model) return;
    if (!this.contains(this.ownerDocument.activeElement)) return;
    this.model.setActive();
    this.terminal.focus();
    if (double) {
      // Second focus will send command to pty.
      this.terminal.focus();
    }
  }

  selectAll() {
    this.terminal?.selectAll();
  }

  hide() {
    if (!this.div) return;
    this.div.terminal.style.visibility = "hidden";
  }

  show() {
    if (!this.div) return;
    this.div.terminal.style.visibility = "visible";
  }
}

const RegisteredTerminalElement = customElements.get("terminal-view") || TerminalElement;
if (!customElements.get("terminal-view")) {
  customElements.define("terminal-view", RegisteredTerminalElement);
}

module.exports = { TerminalElement: RegisteredTerminalElement };
