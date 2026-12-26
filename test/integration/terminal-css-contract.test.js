const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

describe("Terminal default CSS palette", () => {
  let defaults, palette, probe;
  beforeEach(() => {
    defaults = lumine.styles.addStyleSheet(
      fs.readFileSync(path.join(__dirname, "../../spec", "../styles/variables.css"), "utf8"),
      { priority: 1000 },
    );
    probe = document.createElement("span");
    globalThis.attachToDOM(probe);
  });
  afterEach(() => {
    palette?.dispose();
    defaults.dispose();
  });

  function color(name) {
    probe.style.color = `var(--${name})`;
    return getComputedStyle(probe).color;
  }

  it("keeps canvas text, selection and cursor in the syntax palette when the UI has the opposite brightness", () => {
    palette = lumine.styles.addStyleSheet(
      `:root {
      --text-color: rgb(10, 10, 10);
      --text-color-highlight: rgb(20, 20, 20);
      --background-color-selected: rgb(240, 240, 240);
      --scrollbar-color: rgb(30, 30, 30);
      --syntax-text-color: rgb(230, 240, 250);
      --syntax-background-color: rgb(1, 2, 3);
      --syntax-selection-color: rgb(40, 50, 60);
      --syntax-cursor-color: rgb(200, 210, 220);
      --scrollbar-color-editor: rgb(100, 110, 120);
    }`,
      { priority: 2000 },
    );
    assert.equal(color("terminal-text-color"), "rgb(230, 240, 250)");
    assert.equal(color("terminal-background-color"), "rgb(1, 2, 3)");
    assert.equal(color("terminal-selection-background-color"), "rgb(40, 50, 60)");
    assert.equal(color("terminal-selection-text-color"), "rgb(230, 240, 250)");
    assert.equal(color("terminal-cursor-color"), "rgb(200, 210, 220)");
    assert.equal(color("terminal-scrollbar-color"), "rgb(100, 110, 120)");
  });

  it("preserves explicit terminal overrides from a theme or user stylesheet", () => {
    palette = lumine.styles.addStyleSheet(
      ":root { --terminal-text-color: rgb(100, 120, 140); --terminal-selection-text-color: rgb(150, 170, 190); }",
      { priority: 2000 },
    );
    assert.equal(color("terminal-text-color"), "rgb(100, 120, 140)");
    assert.equal(color("terminal-selection-text-color"), "rgb(150, 170, 190)");
  });

  it("uses the editor hover color or mixes the terminal thumb with syntax text", () => {
    palette = lumine.styles.addStyleSheet(
      `:root {
        --scrollbar-color-editor-hover: initial;
        --terminal-scrollbar-color: rgb(40, 80, 120);
        --syntax-text-color: rgb(200, 200, 200);
      }`,
      { priority: 2000 },
    );
    probe.style.color = "color-mix(in srgb, rgb(40, 80, 120) 75%, rgb(200, 200, 200))";
    const mixed = getComputedStyle(probe).color;
    assert.equal(color("terminal-scrollbar-color-hover"), mixed);
    palette.dispose();
    palette = lumine.styles.addStyleSheet(":root { --scrollbar-color-editor-hover: #123456; }", {
      priority: 2000,
    });
    assert.equal(color("terminal-scrollbar-color-hover"), "rgb(18, 52, 86)");
  });
});

describe("Terminal scrollbar presentation boundary", () => {
  let styles, fixture;

  beforeEach(() => {
    // The fixture is offscreen. Let a class stand in for the pointer without
    // changing selector specificity or depending on window focus.
    styles = lumine.styles.addStyleSheet(
      fs
        .readFileSync(path.join(__dirname, "../../spec", "../styles/terminal.css"), "utf8")
        .replaceAll(":hover", ".spec-hover"),
      { priority: 2000 },
    );
    fixture = document.createElement("div");
    fixture.className = "disable-animations";
    fixture.style.cssText = "position:absolute;left:-10000px;top:0;width:400px;height:200px";
    globalThis.attachToDOM(fixture);
  });

  afterEach(() => {
    fixture.remove();
    styles.dispose();
  });

  function mount({ dock = false, nested = false, pane = true, overflow = true } = {}) {
    const terminal = document.createElement("terminal-view");
    terminal.classList.toggle("terminal--scrollbar-scrollable", overflow);
    const scrollable = document.createElement("div");
    scrollable.className = "xterm-scrollable-element";
    const track = document.createElement("div");
    track.className = "scrollbar vertical invisible";
    scrollable.appendChild(track);
    terminal.appendChild(scrollable);
    let parent = fixture;
    if (dock) {
      const dockElement = document.createElement("lumine-dock");
      parent.appendChild(dockElement);
      parent = dockElement;
    }
    if (pane) {
      const paneElement = document.createElement("lumine-pane");
      // Only the real element's DOM presentation is needed; no pane item is
      // opened, terminal initialized or PTY process launched by this fixture.
      paneElement.model = {
        isFocused: () => false,
        isDestroyed: () => false,
        focus() {},
        blur() {},
      };
      paneElement.views = { getView: () => null };
      parent.appendChild(paneElement);
      parent = paneElement.itemViews;
    }
    if (nested) {
      const embedded = document.createElement("div");
      parent.appendChild(embedded);
      parent = embedded;
    }
    parent.appendChild(terminal);
    return track;
  }

  it("keeps a terminal outside pane items permanently visible", () => {
    const style = getComputedStyle(mount({ pane: false }));
    assert.equal(style.opacity, "1");
    assert.equal(style.pointerEvents, "auto");
  });

  it("keeps an embedded terminal visible even inside an unfocused dock", () => {
    const style = getComputedStyle(mount({ dock: true, nested: true }));
    assert.equal(style.opacity, "1");
    assert.equal(style.pointerEvents, "auto");
  });

  it("hides only an unfocused dock's primary terminal item", () => {
    const style = getComputedStyle(mount({ dock: true }));
    assert.equal(style.opacity, "0");
    assert.equal(style.pointerEvents, "none");
  });

  it("keeps focus transient and reveals a center terminal only for activity without a separator", () => {
    const track = mount();
    assert.equal(getComputedStyle(track).opacity, "0");
    assert.equal(getComputedStyle(track).pointerEvents, "none");
    assert.equal(getComputedStyle(track).boxShadow, "none");
    const input = document.createElement("input");
    track.closest("terminal-view").appendChild(input);
    input.focus();
    assert.equal(getComputedStyle(track).opacity, "0");
    track.closest("terminal-view").classList.add("terminal--scrollbar-active");
    assert.equal(getComputedStyle(track).opacity, "1");
    assert.equal(getComputedStyle(track).pointerEvents, "auto");
    assert.equal(getComputedStyle(track).boxShadow, "none");
    track.closest("terminal-view").classList.remove("terminal--scrollbar-active");
    assert.equal(getComputedStyle(track).opacity, "0");
  });

  it("keeps a dragged thumb visible after activity expires", () => {
    const track = mount();
    const thumb = document.createElement("div");
    thumb.className = "slider active";
    track.appendChild(thumb);
    assert.equal(getComputedStyle(track).opacity, "1");
    thumb.classList.remove("active");
    assert.equal(getComputedStyle(track).opacity, "0");
  });

  for (const prefix of ["", "xterm-"]) {
    it(`highlights the ${prefix}slider on hover and drag without expanding it until pressed`, () => {
      const track = mount({ pane: false });
      track.className = `${prefix}scrollbar ${prefix}vertical`;
      track.parentElement.style.cursor = "text";
      track.style.setProperty("--terminal-scrollbar-color", "#123456");
      track.style.setProperty("--terminal-scrollbar-color-hover", "#abcdef");
      const thumb = document.createElement("div");
      thumb.className = `${prefix}slider`;
      thumb.style.background = "red";
      track.appendChild(thumb);
      const style = getComputedStyle(thumb);
      assert.equal(style.cursor, "default");
      assert.equal(style.backgroundColor, "rgb(18, 52, 86)");
      thumb.classList.add("spec-hover");
      assert.equal(style.backgroundColor, "rgb(171, 205, 239)");
      assert.equal(style.borderTopWidth, "3px");
      thumb.classList.replace("spec-hover", `${prefix}active`);
      assert.equal(style.backgroundColor, "rgb(171, 205, 239)");
      assert.equal(style.borderTopWidth, "0px");
      thumb.classList.remove(`${prefix}active`);
      assert.equal(style.backgroundColor, "rgb(18, 52, 86)");
      assert.equal(style.borderTopWidth, "3px");
    });
  }

  for (const nested of [false, true]) {
    it(`hides a fitting ${nested ? "embedded" : "primary"} terminal even during activity`, () => {
      const track = mount({ nested, overflow: false });
      track.closest("terminal-view").classList.add("terminal--scrollbar-active");
      assert.equal(getComputedStyle(track).visibility, "hidden");
    });
  }
});
