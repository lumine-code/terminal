const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Terminal CSS theme values", () => {
  let themes;
  let config;
  let sheet;
  let background;

  beforeEach((t) => {
    background = document.documentElement.style.getPropertyValue(
      "--terminal-internal-operative-background-color",
    );
    themes = require("../../lib/themes");
    config = require("../../lib/config").Config;
    t.mock.method(config, "get", (key) => (key === "appearance.theme" ? "Stylesheet" : {}));
  });

  afterEach(() => {
    sheet?.dispose();
    if (background)
      document.documentElement.style.setProperty(
        "--terminal-internal-operative-background-color",
        background,
      );
    else
      document.documentElement.style.removeProperty(
        "--terminal-internal-operative-background-color",
      );
  });

  it("does not publish terminal or search colors on the document root", () => {
    const property = "--terminal-internal-operative-background-color";
    document.documentElement.style.setProperty(property, "#123456");
    config.get.mock.mockImplementation((key) =>
      key === "appearance.theme" ? "Base16 Tomorrow Light" : {},
    );
    assert.equal(themes.getTheme().background, "#ffffff");
    assert.equal(document.documentElement.style.getPropertyValue(property), "#123456");
    themes.getSearchTheme();
    assert.equal(document.documentElement.style.getPropertyValue(property), "#123456");
  });

  it("resolves relative CSS colors to strings xterm can parse without leaving probes", () => {
    sheet = lumine.styles.addStyleSheet(
      `:root {
      --terminal-text-color: rgb(from rgb(10, 20, 30) calc(r + 5) g b);
      --terminal-color-black: color-mix(in srgb, rgb(1, 2, 3) 100%, white);
      --terminal-result-marker-color: lch(from rgb(50, 60, 70) l c h);
    }`,
      { priority: 2 },
    );
    const children = document.documentElement.children.length;
    const theme = themes.getTheme();
    assert.match(theme.foreground, /^rgba?\(/);
    assert.match(theme.black, /^rgba?\(/);
    const probe = document.createElement("span");
    probe.style.color = theme.foreground;
    globalThis.attachToDOM(probe);
    assert.equal(getComputedStyle(probe).color, "rgb(15, 20, 30)");
    probe.style.color = theme.black;
    assert.equal(getComputedStyle(probe).color, "rgb(1, 2, 3)");
    probe.remove();
    assert.match(themes.getSearchTheme().matchBorder, /^rgba?\(/);
    assert.equal(document.documentElement.children.length, children);
  });

  it("passes the terminal hover override to xterm for both hover and drag", () => {
    sheet = lumine.styles.addStyleSheet(
      `:root {
        --terminal-scrollbar-color: #123456;
        --terminal-scrollbar-color-hover: #abcdef;
      }`,
      { priority: 2000 },
    );
    const theme = themes.getTheme();
    assert.equal(theme.scrollbarSliderBackground, "rgb(18, 52, 86)");
    assert.equal(theme.scrollbarSliderHoverBackground, "rgb(171, 205, 239)");
    assert.equal(theme.scrollbarSliderActiveBackground, theme.scrollbarSliderHoverBackground);
  });

  it("uses actual UI roles for Standard instead of undefined standard-prefixed names", () => {
    config.get.mock.mockImplementation((key) => (key === "appearance.theme" ? "Standard" : {}));
    sheet = lumine.styles.addStyleSheet(
      `:root {
      --app-background-color: rgb(11, 22, 33);
      --text-color: rgb(22, 33, 44);
      --background-color-selected: rgb(33, 44, 55);
      --text-color-selected: rgb(44, 55, 66);
    }`,
      { priority: 2 },
    );
    const theme = themes.getTheme();
    assert.equal(theme.background, "rgb(11, 22, 33)");
    assert.equal(theme.foreground, "rgb(22, 33, 44)");
    assert.equal(theme.selectionBackground, "rgb(33, 44, 55)");
    assert.equal(theme.selectionForeground, "rgb(44, 55, 66)");
    assert.equal(theme.black, undefined);
  });

  it("preserves configured search colors instead of replacing them with stylesheet values", () => {
    const color = (value) => ({ toRGBAString: () => value });
    config.get.mock.mockImplementation((key) =>
      key === "appearance.theme"
        ? "Config"
        : {
            foreground: color("rgb(1, 2, 3)"),
            background: color("rgb(4, 5, 6)"),
            matchBorder: color("rgb(7, 8, 9)"),
            activeMatchBorder: color("rgb(10, 11, 12)"),
            matchBackground: color("rgb(13, 14, 15)"),
            activeMatchBackground: color("rgb(16, 17, 18)"),
          },
    );
    assert.partialDeepStrictEqual(themes.getSearchTheme(), {
      matchBorder: "rgb(7, 8, 9)",
      activeMatchBorder: "rgb(10, 11, 12)",
      matchBackground: "rgb(13, 14, 15)",
      activeMatchBackground: "rgb(16, 17, 18)",
    });
  });

  it("falls back for invalid base colors and leaves undefined ANSI entries to xterm", () => {
    const reader = require("../../lib/theme-color-reader")();
    sheet = lumine.styles.addStyleSheet(
      `:root {
      --terminal-background-color: 20px;
      --syntax-background-color: rgb(12, 23, 34);
      --terminal-color-black: not-a-color;
    }`,
      { priority: 2 },
    );
    try {
      assert.equal(themes.getTheme().background, "rgb(12, 23, 34)");
      assert.equal(themes.getTheme().black, undefined);
      assert.equal(reader.read("--missing-terminal-color"), undefined);
    } finally {
      reader.destroy();
    }
  });
});
