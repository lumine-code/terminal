const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Terminal } = require("@xterm/xterm");
const { resizeTerminal } = require("../../lib/terminal-reflow");

const write = (terminal, data) => new Promise((resolve) => terminal.write(data, resolve));

function history(length, text) {
  return Array.from({ length }, (_, i) => text(i)).join("\r\n");
}

function snapshot(terminal) {
  const b = terminal._core.buffers.normal;
  return [
    b.x,
    b.y,
    b.ybase,
    b.ydisp,
    b.savedX,
    b.savedY,
    b.scrollTop,
    b.scrollBottom,
    b.lines.length,
  ];
}

function assertSameBuffer(actual, expected) {
  assert.deepEqual(snapshot(actual), snapshot(expected));
  const a = actual._core.buffers.normal.lines;
  const b = expected._core.buffers.normal.lines;
  for (let i = 0; i < a.length; i++) {
    const row = a.get(i);
    const reference = b.get(i);
    assert.equal(row.isWrapped, reference.isWrapped, "wrap flag at " + i);
    assert.deepEqual(row._data, reference._data, "cells at " + i);
    assert.deepEqual(row._combined, reference._combined, "combined glyphs at " + i);
    assert.deepEqual(row._extendedAttrs, reference._extendedAttrs, "styles at " + i);
  }
}

async function setup(t, text, options = {}) {
  const sessions = [];
  for (let i = 0; i < 2; i++) {
    const terminal = new Terminal({
      allowProposedApi: true,
      cols: 48,
      rows: 12,
      scrollback: 1200,
      ...options,
    });
    t.after(() => terminal.dispose());
    await write(terminal, text);
    const buffer = terminal._core.buffers.normal;
    const events = [];
    buffer.lines.onInsert(({ index, amount }) => events.push([index, amount]));
    buffer.lines.onTrim((count) => events.push([count]));
    const markers = [0, 30, 800, buffer.ybase].map((row) =>
      terminal.registerMarker(row - buffer.y - buffer.ybase),
    );
    sessions.push({ terminal, buffer, events, markers });
  }
  const [a, b] = sessions;
  const blank = t.mock.method(a.buffer, "getBlankLine");
  function resize(cols, rows = 12) {
    resizeTerminal(a.terminal, cols, rows);
    b.terminal.resize(cols, rows);
    assert.equal(Object.hasOwn(a.buffer, "_reflowSmaller"), false);
    assertSameBuffer(a.terminal, b.terminal);
    assert.deepEqual(a.events, b.events);
    const positions = (s) => s.markers.map((m) => [m.line, m.isDisposed]);
    assert.deepEqual(positions(a), positions(b));
  }
  return { a, b, blank, resize };
}

test("allocates only surviving continuations, including half of the first command", async (t) => {
  const text = history(1300, (i) => "log-" + String(i).padStart(4, "0") + "-" + "x".repeat(34));
  const { a, b, blank, resize } = await setup(t, text, { scrollback: 1200 });
  const oldLast = a.buffer.lines.get(a.buffer.lines.length - 1);
  resize(24);
  assert.equal(blank.mock.callCount(), 606);
  assert.equal(a.buffer.lines.get(0).isWrapped, true);
  assert.ok(a.buffer.lines.get(a.buffer.lines.length - 1) === oldLast, "cursor row identity");
  assert.ok(
    new Set(Array.from({ length: a.buffer.lines.length }, (_, i) => a.buffer.lines.get(i))).size ===
      a.buffer.lines.length,
    "each row is independent",
  );
  await Promise.all([a, b].map(({ terminal }) => write(terminal, "\r\nnext")));
  assertSameBuffer(a.terminal, b.terminal);
  resize(49);
});

for (const scrollback of [1100, 1250, 3000]) {
  test(
    "matches native cursor, scroll, styles and trim events with scrollback " + scrollback,
    async (t) => {
      const text =
        history(1210, (i) =>
          i % 4 === 0
            ? "short"
            : "\x1b[38;2;43;67;98;4:3m" + "a".repeat(23) + "b\u0301界e\u0301" + i + "\x1b[0m",
        ) + "\x1b7";
      const { a, b, resize } = await setup(t, text);
      for (const { terminal, buffer } of [a, b]) {
        terminal.options.scrollback = scrollback;
        buffer.ydisp = 27;
      }
      resize(24);
      resize(48);
    },
  );
}

test("tracks the moving cursor exemption when there is room for extra rows", async (t) => {
  const { a, b, resize } = await setup(t, history(1050, () => "Z".repeat(36)) + "\x1b[8A", {
    scrollback: 1500,
  });
  assert.equal(a.buffer.y, b.buffer.y);
  resize(24);
  resize(48);
});

test("handles a reflowable cursor line and mixed lengths at both boundaries", async (t) => {
  const text = history(1210, (i) => "x".repeat([0, 24, 25, 47, 48][i % 5]));
  const { resize } = await setup(t, text, { reflowCursorLine: true });
  resize(24);
  resize(48);
});

test("rewraps mixed groups and clears the old background after a short final row", async (t) => {
  const text = history(
    1100,
    (i) => "\x1b[48;2;43;23;9m" + "a\u0301".repeat([8, 55, 60, 90, 116][i % 5]) + "\x1b[K\x1b[0m",
  );
  const { resize } = await setup(t, text, { scrollback: 4600 });
  resize(34);
  resize(24);
  resize(48);
});

for (const [name, text, cols, rows] of [
  ["a wide glyph after padding at the old width", "x".repeat(47) + "界", 24, 12],
  ["wide glyph at the edge", "x".repeat(23) + "界", 24, 12],
  ["a wide glyph at a later boundary", "x".repeat(31) + "界", 16, 12],
  ["simultaneous height change", "text", 24, 14],
]) {
  test("leaves " + name + " to xterm", async (t) => {
    const { resize } = await setup(
      t,
      history(1200, (i) => (i === 800 ? text : "x".repeat(29))),
    );
    resize(cols, rows);
    resize(48, rows);
  });
}

test("splits long rows several times and preserves a saved cursor", async (t) => {
  const { resize } = await setup(t, history(1140, (i) => "z".repeat(38) + i) + "\x1b7", {
    scrollback: 4800,
  });
  resize(12);
  resize(48);
});

for (const scrollback of [22, 23, 1202, 1203]) {
  test(
    "preserves the newest row when trimming a partial group at scrollback " + scrollback,
    async (t) => {
      const terminal = new Terminal({ cols: 48, rows: 12, scrollback });
      t.after(() => terminal.dispose());
      const pieces = ["a", "b", "c", "d"].map((char) => char.repeat(12));
      await write(terminal, (pieces.join("") + "\r\n").repeat(1300) + "tail");
      resizeTerminal(terminal, 12, 12);
      const { lines } = terminal._core.buffer;
      assert.equal(Object.hasOwn(lines, "set"), false);
      assert.equal(lines.get(lines.length - 1).translateToString(true), "tail");
      for (let i = 0; i < lines.length - 1; i++) {
        const part = (4 - ((lines.length - 1 - i) % 4)) % 4;
        assert.equal(lines.get(i).translateToString(true), pieces[part]);
        assert.equal(lines.get(i).isWrapped, part !== 0);
      }
      await write(terminal, "!");
      assert.equal(lines.get(lines.length - 1).translateToString(true), "tail!");
    },
  );
}

test("restores the original resize method after a failed resize", async (t) => {
  const { a } = await setup(
    t,
    history(1100, () => "data"),
  );
  const native = a.buffer._reflowSmaller;
  t.mock.method(a.terminal, "resize", () => {
    throw new Error("cancelled");
  });
  assert.throws(() => resizeTerminal(a.terminal, 24, 12), /cancelled/);
  assert.equal(a.buffer._reflowSmaller, native);
  assert.equal(Object.hasOwn(a.buffer, "_reflowSmaller"), false);
});
