const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Terminal } = require("@xterm/xterm");
const { setTimeout: wait } = require("node:timers/promises");
const { resizeTerminal, cancelReflowCleanup } = require("../../lib/terminal-reflow");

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
    t.after(() => {
      cancelReflowCleanup(terminal);
      terminal.dispose();
    });
    await write(terminal, text);
    const buffer = terminal._core.buffers.normal;
    const events = [];
    buffer.lines.onInsert(({ index, amount }) => events.push([index, amount]));
    buffer.lines.onTrim((count) => events.push([count]));
    buffer.lines.onDelete(({ index, amount }) => events.push(["delete", index, amount]));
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
    assert.equal(Object.hasOwn(a.buffer, "_reflowLarger"), false);
    assert.equal(Object.hasOwn(a.buffer, "resize"), false);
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
  test("matches xterm for " + name, async (t) => {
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

test("a partial join only grows retained rows and leaves the next group intact", async (t) => {
  const text = history(1000, (i) => "x".repeat(215) + String(i).padStart(3, "0")) + "\r\ntail";
  const { a, resize } = await setup(t, text, { scrollback: 14000 });
  const first = a.buffer.lines.get(0);
  const third = a.buffer.lines.get(2);
  const discarded = t.mock.method(a.buffer.lines.get(3), "resize");
  resize(80);
  assert.equal(discarded.mock.callCount(), 0);
  assert.equal(a.buffer.lines.length, 3001);
  assert.ok(a.buffer.lines.get(0) === first, "group head");
  assert.ok(a.buffer.lines.get(2) === third, "last surviving continuation");
  assert.equal(third.translateToString(true), "x".repeat(55) + "000");
  resize(39);
  resize(57);
  resize(80);
});

test("reflows without dropping rows when a partial join only moves cells", async (t) => {
  const text = history(2300, (i) => "abc".repeat(28) + i) + "\r\ntail";
  const { a, resize } = await setup(t, text, { scrollback: 6000 });
  resize(53);
  assert.equal(a.buffer.lines.length, 4601);
  assert.deepEqual(a.events, []);
  resize(48);
});

test("retains mixed wide glyphs and attributes across multiple padded boundaries", async (t) => {
  const chunk = "\x1b[4:3;31m" + "a".repeat(47) + "界" + "b\u0301".repeat(28) + "🐈" + "\x1b[0m";
  const { resize } = await setup(t, history(850, (i) => chunk.repeat(3) + i) + "\r\ntail", {
    scrollback: 18000,
  });
  resize(21);
  resize(64);
  resize(83);
  resize(48);
});

test("a cleared final continuation does not consume the next hard line", async (t) => {
  const { a, b, resize } = await setup(
    t,
    history(1500, (i) => "X".repeat(143) + i),
    { scrollback: 15000 },
  );
  for (const { buffer } of [a, b]) buffer.lines.get(8).fill(buffer.getNullCell());
  assert.equal(a.buffer.lines.get(8).isWrapped, true);
  assert.equal(a.buffer.lines.get(9).isWrapped, false);
  resize(36);
  resize(63);
});

test("widening reuses the head of each group without expanding discarded continuations", async (t) => {
  const text =
    history(2400, (i) => "\x1b[4:3;31m" + "é".repeat(45) + "abc" + "e\u0301" + i + "\x1b[0m") +
    "\x1b7";
  const { a, b, resize } = await setup(t, text, { scrollback: 5200 });
  const first = a.buffer.lines.get(0);
  const discarded = a.buffer.lines.get(1);
  const expand = t.mock.method(discarded, "resize");
  for (const session of [a, b]) session.buffer.ydisp = 47;
  resize(80);
  assert.equal(expand.mock.callCount(), 0);
  assert.ok(a.buffer.lines.get(0) === first, "the first physical row stays attached");
  assert.equal(a.buffer.lines.length, 2401);
  await Promise.all([a, b].map(({ terminal }) => write(terminal, "\x1b8!\r\nnext")));
  assertSameBuffer(a.terminal, b.terminal);
});

test("respects the wrapped cursor when there are more merges below it", async (t) => {
  const text = history(2200, (i) => String(i) + "z".repeat(60)) + "\x1b[7A";
  const { resize } = await setup(t, text, { scrollback: 5000 });
  resize(90);
});

test("keeps batched cells independent across partial joins, native resizes and recycling", async (t) => {
  const text = history(4350, (i) => "line" + i + "-" + "a".repeat(32));
  const { a, b, resize } = await setup(t, text, { scrollback: 9000 });
  resize(24);
  const row = a.buffer.lines.get(1);
  const native = b.buffer.lines.get(1);
  assert.ok(
    Object.getPrototypeOf(row) === Object.getPrototypeOf(native),
    "native BufferLine prototype",
  );
  assert.deepEqual(
    Object.keys(row)
      .filter((key) => typeof row[key] !== "function")
      .sort(),
    Object.keys(native).sort(),
  );
  assert.equal(row.isWrapped, true);
  assert.ok(row._combined !== a.buffer.lines.get(3)._combined, "independent combined glyphs");
  assert.ok(row._extendedAttrs !== a.buffer.lines.get(3)._extendedAttrs, "independent attributes");
  const one = row._data;
  const two = a.buffer.lines.get(3)._data;
  assert.ok(one.buffer === two.buffer, "two continuations share an allocation");
  assert.ok(Math.abs(one.byteOffset - two.byteOffset) >= one.byteLength, "no overlapping cells");
  resize(30);
  resize(47);
  resize(82);
  resize(38);
  // A simultaneous height change bypasses the width-only adapter.
  resize(88, 15);
  for (const { terminal } of [a, b]) terminal.options.scrollback = 4200;
  await Promise.all([a, b].map(({ terminal }) => write(terminal, "\r\nnew row".repeat(180))));
  assertSameBuffer(a.terminal, b.terminal);
  resize(48, 15);
  resize(80, 15);
});

test("lets xterm handle wide glyph padding and alternate-screen changes on a large history", async (t) => {
  const text = history(2200, (i) => "x".repeat(47) + "界" + i);
  const { a, b, resize } = await setup(t, text, { scrollback: 5200 });
  await Promise.all([a, b].map(({ terminal }) => write(terminal, "\x1b[?1049hfull screen")));
  resize(74);
  resize(37);
  await Promise.all([a, b].map(({ terminal }) => write(terminal, "\x1b[?1049l")));
  assertSameBuffer(a.terminal, b.terminal);
});

test("reuses spare capacity on reversal and returns idle compaction to xterm at rest", async (t) => {
  const terminal = new Terminal({ cols: 88, rows: 12, scrollback: 5000 });
  t.after(() => {
    cancelReflowCleanup(terminal);
    terminal.dispose();
  });
  await write(
    terminal,
    history(4500, (i) => "short " + i),
  );
  const row = terminal._core.buffer.lines.get(60);
  const storage = row._data.buffer;
  resizeTerminal(terminal, 42, 12);
  await wait(50);
  resizeTerminal(terminal, 88, 12);
  assert.ok(row._data.buffer === storage, "a quick reversal reuses the original capacity");
  resizeTerminal(terminal, 42, 12);
  for (let i = 0; i < 200 && row._data.buffer === storage; i++) await wait(20);
  assert.equal(row._data.buffer.byteLength, row._data.byteLength);
  assert.equal(row.translateToString(true), "short 60");
});

test("removes the widening adapter after a failed resize", async (t) => {
  const { a } = await setup(
    t,
    history(4200, () => "data"),
    { scrollback: 5000 },
  );
  const native = a.buffer.resize;
  t.mock.method(a.terminal, "resize", () => {
    throw new Error("cancelled");
  });
  assert.throws(() => resizeTerminal(a.terminal, 80, 12), /cancelled/);
  assert.equal(a.buffer.resize, native);
  assert.equal(Object.hasOwn(a.buffer, "resize"), false);
});

test("keeps the surviving suffix of one very long line with frequent wide glyph breaks", async (t) => {
  const terminal = new Terminal({ cols: 48, rows: 12, scrollback: 5000 });
  t.after(() => {
    cancelReflowCleanup(terminal);
    terminal.dispose();
  });
  const text = "x界".repeat(72000);
  await write(terminal, text + "\r\ntail");
  resizeTerminal(terminal, 5, 12);
  const buffer = terminal.buffer.normal;
  assert.equal(buffer.length, 5012);
  const read = () =>
    Array.from({ length: buffer.length - 1 }, (_, i) =>
      buffer.getLine(i).translateToString(true),
    ).join("");
  // Every three repeats occupy two rows, "x界x" (one padding cell)
  // and "界x界". The oldest surviving row is the second of a pair.
  const suffix = "界x界" + "x界".repeat(2505 * 3);
  assert.equal(buffer.getLine(0).isWrapped, true);
  assert.equal(read(), suffix);
  resizeTerminal(terminal, 9, 12);
  assert.equal(read(), suffix);
  assert.equal(buffer.getLine(buffer.length - 1).translateToString(true), "tail");
  await write(terminal, "!");
  assert.equal(buffer.getLine(buffer.length - 1).translateToString(true), "tail!");
});

test("restores the padding after a wide glyph clipped while its group held the cursor", async (t) => {
  const { a, b, resize } = await setup(t, "a\r\n".repeat(4200) + "xxxxxabc界", {
    cols: 5,
    scrollback: 5000,
  });
  resize(4);
  const clipped = a.buffer.lines.get(4201);
  assert.equal(clipped.getTrimmedLength(), 5);
  await Promise.all([a, b].map(({ terminal }) => write(terminal, "\r\ntail")));
  resize(12);
  assert.equal(a.buffer.lines.get(4200).getWidth(8), 1);
});
