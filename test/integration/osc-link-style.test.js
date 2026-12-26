const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Terminal } = require("@xterm/xterm");
const { suppressOscLinkUnderline } = require("../../lib/link-detection/osc-link-style");

const URI = "https://example.com/a;b";
const START = `\x1b]8;id=shared;${URI}\x07`;
const END = "\x1b]8;;\x07";

function write(terminal, text) {
  return new Promise((resolve) => terminal.write(text, resolve));
}

describe("OSC 8 link styles", () => {
  let terminal, adapter;

  beforeEach(() => {
    terminal = new Terminal({ allowProposedApi: true, cols: 80, rows: 5 });
    adapter = suppressOscLinkUnderline(terminal);
  });

  afterEach(() => {
    adapter.dispose();
    terminal.dispose();
  });

  function cell(column, row = 0) {
    return terminal.buffer.active.getLine(row).getCell(column);
  }

  it("checks the installed xterm attribute boundary explicitly", () => {
    assert.equal(require("@xterm/xterm/package.json").version, "6.0.0");
    assert.throws(
      () => suppressOscLinkUnderline({}),
      (error) =>
        error instanceof Error &&
        error.message === "Terminal: Unsupported xterm OSC 8 attribute API.",
    );
    assert.throws(
      () => suppressOscLinkUnderline({ _core: { _inputHandler: { getAttrData: () => ({}) } } }),
      (error) =>
        error instanceof Error &&
        error.message === "Terminal: Unsupported xterm OSC 8 attribute API.",
    );
  });

  it("keeps OSC 8 metadata without underlining its ordinary text", async () => {
    await write(terminal, `${START}link${END}plain`);

    assert.equal(cell(0).isUnderline(), 0);
    assert.equal(cell(0).extended.underlineStyle, 0);
    assert.ok(cell(0).extended.urlId > 0);
    const links = terminal._core._linkProviderService.linkProviders;
    let supplied;
    links[0].provideLinks(1, (reply) => (supplied = reply));
    assert.equal(supplied.length, 1);
    assert.equal(supplied[0].text, URI);
    assert.deepEqual(supplied[0].range, { start: { x: 1, y: 1 }, end: { x: 4, y: 1 } });
    assert.deepEqual(terminal._core._oscLinkService.getLinkData(cell(0).extended.urlId), {
      id: "shared",
      uri: URI,
    });
    assert.equal(cell(4).extended.urlId, 0);
    assert.equal(cell(4).isUnderline(), 0);
  });

  it("preserves genuine ANSI underline styles inside and outside links", async () => {
    await write(
      terminal,
      `\x1b[4mS${START}S\x1b[4:2mD\x1b[4:3mC\x1b[4:4mO\x1b[4:5mA\x1b[24mN${END}\x1b[4mS`,
    );

    for (const [column, style] of [
      [0, 1],
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
      [5, 5],
      [6, 0],
      [7, 1],
    ]) {
      assert.equal(Boolean(cell(column).isUnderline()), style !== 0);
      assert.equal(cell(column).extended.underlineStyle, style);
      assert.equal(cell(column).extended.urlId > 0, column >= 1 && column <= 6);
    }
  });

  it("preserves underline color, foreground and background across attribute clones", async () => {
    await write(terminal, `\x1b[31;44;4:3;58;2;12;34;56m${START}A\x1b[59mB${END}C`);

    assert.equal(cell(0).getUnderlineStyle(), 3);
    assert.equal(cell(0).getUnderlineColor(), (12 << 16) | (34 << 8) | 56);
    assert.equal(cell(0).isUnderlineColorRGB(), true);
    for (const column of [0, 1, 2]) {
      assert.equal(cell(column).getFgColor(), 1);
      assert.equal(cell(column).getBgColor(), 4);
      assert.equal(cell(column).getUnderlineStyle(), 3);
    }
    assert.equal(cell(1).getUnderlineColor(), cell(2).getUnderlineColor());
    assert.equal(cell(1).getUnderlineColorMode(), cell(2).getUnderlineColorMode());
    assert.equal(cell(2).extended.urlId, 0);
  });

  it("resets ANSI underline on SGR 0 while retaining the open hyperlink", async () => {
    await write(terminal, `${START}\x1b[4:3mC\x1b[0mN${END}`);

    assert.equal(cell(0).getUnderlineStyle(), 3);
    assert.equal(cell(1).isUnderline(), 0);
    assert.equal(cell(1).extended.underlineStyle, 0);
    assert.equal(cell(1).extended.urlId, cell(0).extended.urlId);
  });

  it("packs only the genuine ANSI style for the WebGL renderer", async () => {
    await write(terminal, `${START}N\x1b[4:3;58;2;12;34;56mC${END}`);
    // CellColorResolver feeds extended.ext into TextureAtlas's own attributes.
    // Reconstruct them exactly as that renderer does, with no URL metadata.
    const Base = new Terminal({ allowProposedApi: true });
    try {
      const rendered = Base._core._inputHandler.getAttrData().clone();
      rendered.fg = cell(0).fg;
      rendered.bg = cell(0).bg;
      rendered.extended.ext = cell(0).extended.ext;
      assert.equal(rendered.isUnderline(), 0);
      rendered.fg = cell(1).fg;
      rendered.bg = cell(1).bg;
      rendered.extended.ext = cell(1).extended.ext;
      assert.ok(rendered.isUnderline());
      assert.equal(rendered.getUnderlineStyle(), 3);
      assert.equal(rendered.getUnderlineColor(), (12 << 16) | (34 << 8) | 56);
    } finally {
      Base.dispose();
    }
  });

  for (const reset of ["public", "RIS", "soft"]) {
    it(`keeps adapting links after ${reset} reset`, async () => {
      await write(terminal, `${START}old${END}`);
      if (reset === "public") terminal.reset();
      else await write(terminal, reset === "RIS" ? "\x1bc" : "\x1b[!p\r");
      await write(terminal, `${START}new${END}`);

      assert.equal(cell(0).getChars(), "n");
      assert.equal(cell(0).isUnderline(), 0);
      assert.ok(cell(0).extended.urlId > 0);
    });
  }

  it("retains xterm's default handling of malformed OSC 8 and sequential links", async () => {
    await write(
      terminal,
      `\x1b]8;malformed\x07P${START}A\x1b]8;;https://example.com/other\x07B${END}P`,
    );

    assert.equal(cell(0).extended.urlId, 0);
    assert.ok(cell(1).extended.urlId > 0);
    assert.ok(cell(2).extended.urlId > 0);
    assert.notEqual(cell(2).extended.urlId, cell(1).extended.urlId);
    assert.equal(cell(3).extended.urlId, 0);
    for (const column of [0, 1, 2, 3]) assert.equal(cell(column).isUnderline(), 0);
  });

  it("leaves the intrinsic OSC 8 style of another terminal unchanged", async () => {
    const other = new Terminal({ allowProposedApi: true });
    try {
      await write(terminal, `${START}A${END}`);
      await write(other, `${START}B${END}`);

      assert.equal(cell(0).isUnderline(), 0);
      const otherCell = other.buffer.active.getLine(0).getCell(0);
      assert.ok(otherCell.isUnderline());
      assert.equal(otherCell.extended.underlineStyle, 5);
    } finally {
      other.dispose();
    }
  });

  it("removes the parser hook and restores current attributes on dispose", async () => {
    await write(terminal, `${START}A`);
    const id = cell(0).extended.urlId;
    adapter.dispose();
    adapter.dispose();
    await write(terminal, `B${END}${START}C${END}`);

    assert.equal(cell(0).isUnderline(), 0);
    assert.equal(cell(1).extended.urlId, id);
    assert.ok(cell(1).isUnderline());
    assert.equal(cell(2).extended.underlineStyle, 5);
  });
});
