const etch = require("@lumine-code/etch");
const { CompositeDisposable, TextEditor } = require("lumine");
const { getSearchTheme } = require("./themes");

const $ = etch.dom;

class FindPalette {
  visible = false;

  term = "";
  resultCount = 0;
  resultIndex = -1;

  #showRequest;
  #observedEditor;
  #editorSubscription;
  subscriptions = new CompositeDisposable();

  #searchThemes;

  get searchTheme() {
    // A terminal can move between windows. Never retain a closed window's
    // document just to cache the colors of the last search.
    const root = this.element.ownerDocument.documentElement;
    this.#searchThemes ??= new WeakMap();
    if (!this.#searchThemes.has(root)) this.#searchThemes.set(root, getSearchTheme(root));
    return this.#searchThemes.get(root);
  }

  constructor(searchAddon, { onDidNavigate } = {}) {
    this.searchAddon = searchAddon;
    this.onDidNavigate = onDidNavigate;
    etch.initialize(this);

    this.subscriptions.add(
      this.searchAddon.onDidChangeResults((event) => {
        this.update({
          resultIndex: event.resultIndex,
          resultCount: event.resultCount,
        });
      }),
    );

    // Most terminals never open Find. Resolve only on the next search.
    const invalidate = () => (this.#searchThemes = undefined);
    this.subscriptions.add(
      lumine.config.onDidChange("terminal.appearance", invalidate),
      lumine.themes.onDidChangeVariables(invalidate),
    );
  }

  search(term) {
    const found = this.searchAddon.findNext(term, { decorations: this.searchTheme });
    if (found) this.onDidNavigate?.();
    // setText can notify synchronously. Publish the query before the
    // editor echoes it so a selection search advances only once.
    this.term = term;
    if (this.refs.search) {
      let text = this.refs.search.getText();
      if (text !== term) {
        this.refs.search.setText(term);
      }
    }
  }

  async show(prefilledText) {
    const request = (this.#showRequest = {});
    await this.update({ visible: true });
    if (this.destroyed || this.#showRequest !== request || !this.refs.search) return;
    if (prefilledText) this.search(prefilledText);
    this.refs.search.getElement()?.focus();
    this.refs.search.selectAll();
  }

  hide() {
    this.#showRequest = undefined;
    this.#detachEditor();
    this.searchAddon.clearDecorations();
    return this.update({ visible: false });
  }

  toggle() {
    return this.visible ? this.hide() : this.show();
  }

  findNext() {
    if (this.resultCount === 0) return false;
    if (!this.term) return false;
    this.searchAddon.findNext(this.term, { decorations: this.searchTheme });
    this.onDidNavigate?.();
  }

  findPrevious() {
    if (this.resultCount === 0) return false;
    if (!this.term) return false;
    this.searchAddon.findPrevious(this.term, { decorations: this.searchTheme });
    this.onDidNavigate?.();
  }

  async update({ term, visible, resultCount, resultIndex }) {
    if (this.destroyed) return;
    let changed = false;

    if (term !== undefined && this.term !== term) {
      changed = true;
      this.search(term);
    }

    if (visible !== undefined && this.visible !== visible) {
      changed = true;
      this.visible = visible;
    }

    if (typeof resultCount === "number" && this.resultCount !== resultCount) {
      changed = true;
      this.resultCount = resultCount;
    }

    if (typeof resultIndex === "number" && this.resultIndex !== resultIndex) {
      changed = true;
      this.resultIndex = resultIndex;
    }

    return changed ? etch.update(this) : Promise.resolve();
  }

  destroy() {
    if (this.destroyed) return this.destruction;
    this.destroyed = true;
    this.#detachEditor();
    this.subscriptions.dispose();
    return (this.destruction = etch.destroy(this));
  }

  #detachEditor() {
    this.#editorSubscription?.dispose();
    this.#editorSubscription = undefined;
    this.#observedEditor = undefined;
  }

  readAfterUpdate() {
    if (this.destroyed || !this.visible) return;
    const editor = this.refs.search;
    if (!editor || this.#observedEditor === editor) return;
    this.#detachEditor();
    this.#observedEditor = editor;
    this.#editorSubscription = editor.onDidChange(() => {
      this.update({ term: editor.getText() });
    });
  }

  render() {
    if (!this.visible) {
      // return null;
      return $.div({ ref: "element", className: "terminal-find-palette tool-panel", hidden: true });
    }

    let resultCountElement = null;
    if (this.resultCount > 0) {
      resultCountElement = $.div(
        { className: "terminal-find-palette__result-count" },
        this.resultIndex < 0
          ? `${this.resultCount} ${this.resultCount === 1 ? "match" : "matches"}`
          : `${this.resultIndex + 1} of ${this.resultCount}`,
      );
    }

    let result = $.div(
      { ref: "element", className: "terminal-find-palette tool-panel" },
      $.div({ className: "terminal-find-palette__label" }, "Find:"),
      $(TextEditor, {
        mini: true,
        ref: "search",
        placeholderText: "Query",
        readOnly: false,
      }),
      resultCountElement,
      $.button({
        ref: "btnClose",
        onclick: () => this.hide(),
        type: "button",
        className: "terminal-find-palette__btn-close native-key-bindings icon icon-x clickable",
        attributes: { "aria-label": "Close terminal search" },
      }),
    );

    return result;
  }
}

module.exports = FindPalette;
