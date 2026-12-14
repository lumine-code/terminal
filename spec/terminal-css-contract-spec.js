const fs = require("fs");
const path = require("path");

describe("Terminal default CSS palette", () => {
  let defaults, palette, probe;
  beforeEach(() => {
    defaults = lumine.styles.addStyleSheet(
      fs.readFileSync(path.join(__dirname, "../styles/variables.css"), "utf8"),
      { priority: 1000 },
    );
    probe = document.createElement("span");
    jasmine.attachToDOM(probe);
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
    expect(color("terminal-text-color")).toBe("rgb(230, 240, 250)");
    expect(color("terminal-background-color")).toBe("rgb(1, 2, 3)");
    expect(color("terminal-selection-background-color")).toBe("rgb(40, 50, 60)");
    expect(color("terminal-selection-text-color")).toBe("rgb(230, 240, 250)");
    expect(color("terminal-cursor-color")).toBe("rgb(200, 210, 220)");
    expect(color("terminal-scrollbar-color")).toBe("rgb(100, 110, 120)");
  });

  it("preserves explicit terminal overrides from a theme or user stylesheet", () => {
    palette = lumine.styles.addStyleSheet(
      ":root { --terminal-text-color: rgb(100, 120, 140); --terminal-selection-text-color: rgb(150, 170, 190); }",
      { priority: 2000 },
    );
    expect(color("terminal-text-color")).toBe("rgb(100, 120, 140)");
    expect(color("terminal-selection-text-color")).toBe("rgb(150, 170, 190)");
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
    expect(color("terminal-scrollbar-color-hover")).toBe(mixed);
    palette.dispose();
    palette = lumine.styles.addStyleSheet(":root { --scrollbar-color-editor-hover: #123456; }", {
      priority: 2000,
    });
    expect(color("terminal-scrollbar-color-hover")).toBe("rgb(18, 52, 86)");
  });
});

describe("Terminal scrollbar presentation boundary", () => {
  let styles, fixture;

  beforeEach(() => {
    // The fixture is offscreen. Let a class stand in for the pointer without
    // changing selector specificity or depending on window focus.
    styles = lumine.styles.addStyleSheet(
      fs
        .readFileSync(path.join(__dirname, "../styles/terminal.css"), "utf8")
        .replaceAll(":hover", ".spec-hover"),
      { priority: 2000 },
    );
    fixture = document.createElement("div");
    fixture.className = "disable-animations";
    fixture.style.cssText = "position:absolute;left:-10000px;top:0;width:400px;height:200px";
    jasmine.attachToDOM(fixture);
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
    expect(style.opacity).toBe("1");
    expect(style.pointerEvents).toBe("auto");
  });

  it("keeps an embedded terminal visible even inside an unfocused dock", () => {
    const style = getComputedStyle(mount({ dock: true, nested: true }));
    expect(style.opacity).toBe("1");
    expect(style.pointerEvents).toBe("auto");
  });

  it("hides only an unfocused dock's primary terminal item", () => {
    const style = getComputedStyle(mount({ dock: true }));
    expect(style.opacity).toBe("0");
    expect(style.pointerEvents).toBe("none");
  });

  it("keeps focus transient and reveals a center terminal only for activity without a separator", () => {
    const track = mount();
    expect(getComputedStyle(track).opacity).toBe("0");
    expect(getComputedStyle(track).pointerEvents).toBe("none");
    expect(getComputedStyle(track).boxShadow).toBe("none");
    const input = document.createElement("input");
    track.closest("terminal-view").appendChild(input);
    input.focus();
    expect(getComputedStyle(track).opacity).toBe("0");
    track.closest("terminal-view").classList.add("terminal--scrollbar-active");
    expect(getComputedStyle(track).opacity).toBe("1");
    expect(getComputedStyle(track).pointerEvents).toBe("auto");
    expect(getComputedStyle(track).boxShadow).toBe("none");
    track.closest("terminal-view").classList.remove("terminal--scrollbar-active");
    expect(getComputedStyle(track).opacity).toBe("0");
  });

  it("keeps a dragged thumb visible after activity expires", () => {
    const track = mount();
    const thumb = document.createElement("div");
    thumb.className = "slider active";
    track.appendChild(thumb);
    expect(getComputedStyle(track).opacity).toBe("1");
    thumb.classList.remove("active");
    expect(getComputedStyle(track).opacity).toBe("0");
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
      expect(style.cursor).toBe("default");
      expect(style.backgroundColor).toBe("rgb(18, 52, 86)");
      thumb.classList.add("spec-hover");
      expect(style.backgroundColor).toBe("rgb(171, 205, 239)");
      expect(style.borderTopWidth).toBe("3px");
      thumb.classList.replace("spec-hover", `${prefix}active`);
      expect(style.backgroundColor).toBe("rgb(171, 205, 239)");
      expect(style.borderTopWidth).toBe("0px");
      thumb.classList.remove(`${prefix}active`);
      expect(style.backgroundColor).toBe("rgb(18, 52, 86)");
      expect(style.borderTopWidth).toBe("3px");
    });
  }

  for (const nested of [false, true]) {
    it(`hides a fitting ${nested ? "embedded" : "primary"} terminal even during activity`, () => {
      const track = mount({ nested, overflow: false });
      track.closest("terminal-view").classList.add("terminal--scrollbar-active");
      expect(getComputedStyle(track).visibility).toBe("hidden");
    });
  }
});
