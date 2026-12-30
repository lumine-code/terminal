const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Terminal } = require("@xterm/xterm");
const { TerminalOutput } = require("../../lib/terminal-output");

function session(t) {
  const pty = { pause: t.mock.fn(), resume: t.mock.fn() };
  const writes = [];
  const turns = [];
  const output = new TerminalOutput(
    { write: (text, parsed) => writes.push({ text, parsed }) },
    pty,
    (callback) => turns.push(callback),
  );
  let next = 0;
  function acknowledge() {
    const end = writes.length;
    while (next < end) writes[next++].parsed?.();
    assert.equal(writes.length, end, "a parser acknowledgement must not refill the same turn");
    assert.ok(turns.length <= 1);
  }
  function drain() {
    acknowledge();
    while (turns.length) {
      turns.shift()();
      acknowledge();
    }
  }
  return { pty, writes, output, turns, acknowledge, drain };
}

test("forwards short prompts immediately and checks progress across many small writes", (t) => {
  const { output, writes, pty, turns, acknowledge, drain } = session(t);
  output.write("$ ");
  assert.deepEqual(writes, [{ text: "$ ", parsed: undefined }]);
  for (let i = 0; i < 160; i++) output.write("a".repeat(1024));
  assert.equal(pty.pause.mock.callCount(), 1);
  // Some output was already in transit when the worker was paused.
  output.write("b".repeat(8192));
  assert.equal(pty.pause.mock.callCount(), 1);
  acknowledge();
  assert.equal(turns.length, 1);
  assert.equal(output.hasBacklog, true);
  assert.equal(pty.resume.mock.callCount(), 0);
  drain();
  assert.equal(output.hasBacklog, false);
  assert.equal(pty.resume.mock.callCount(), 1);
  assert.equal(
    writes.map(({ text }) => text).join(""),
    "$ " + "a".repeat(160 * 1024) + "b".repeat(8192),
  );
});

test("a single oversized redraw drains in order even if the PTY exits mid-batch", (t) => {
  const { output, writes, pty, turns, acknowledge } = session(t);
  const chunks = ["before", "x".repeat(512 * 1024), "after"];
  for (const chunk of chunks) output.write(chunk);
  output.write("more");
  assert.equal(pty.pause.mock.callCount(), 1);
  pty.destroyed = true;
  let start = 0;
  for (;;) {
    const batch = writes.slice(start);
    assert.ok(batch.length > 0);
    assert.ok(batch.every(({ text }) => text.length <= 8192));
    assert.ok(batch.reduce((n, item) => n + item.text.length, 0) <= 48 * 1024);
    start = writes.length;
    acknowledge();
    if (!turns.length) break;
    turns.shift()();
  }
  assert.equal(writes.map(({ text }) => text).join(""), chunks.join("") + "more");
  assert.equal(pty.resume.mock.callCount(), 0);
});

test("retiring a renderer prevents queued writes and acknowledgements from reviving it", (t) => {
  const { output, writes, pty } = session(t);
  output.write("x".repeat(512 * 1024));
  const sent = writes.length;
  output.dispose();
  for (const { parsed } of writes) parsed?.();
  assert.equal(writes.length, sent);
  assert.equal(pty.resume.mock.callCount(), 0);
});

test("late parser checkpoints cannot resume a closed PTY or its replacement", (t) => {
  const retired = session(t);
  const current = session(t);
  for (const { output } of [retired, current]) output.write("x".repeat(150 * 1024));
  retired.pty.destroyed = true;
  retired.drain();
  assert.equal(retired.pty.resume.mock.callCount(), 0);
  assert.equal(current.pty.resume.mock.callCount(), 0);
  current.drain();
  assert.equal(current.pty.resume.mock.callCount(), 1);
});

test("a queued continuation cannot write after a renderer is retired", (t) => {
  const { output, writes, pty, turns, acknowledge, drain } = session(t);
  output.write("abc".repeat(90000));
  const sent = writes.length;
  acknowledge();
  assert.equal(turns.length, 1);
  output.dispose();
  drain();
  assert.equal(writes.length, sent);
  assert.equal(pty.resume.mock.callCount(), 0);
});

test("tiny chunks yield to a second session and retain order during a refill", (t) => {
  const slow = session(t);
  const interactive = session(t);
  const text = "abc".repeat(2000);
  for (const char of text) slow.output.write(char);
  assert.ok(slow.writes.length <= 128);
  slow.acknowledge();
  assert.equal(slow.turns.length, 1);
  assert.equal(slow.pty.pause.mock.callCount(), 0);
  interactive.output.write("prompt");
  assert.equal(interactive.writes[0].text, "prompt");
  slow.output.write("end");
  slow.drain();
  assert.equal(slow.writes.map(({ text }) => text).join(""), text + "end");
  assert.ok(slow.writes.length < 140);
});

test("tracks short writes still in xterm before the first flow control checkpoint", async (t) => {
  const terminal = new Terminal({ cols: 80, rows: 4 });
  t.after(() => terminal.dispose());
  const output = new TerminalOutput(terminal, {});
  const parsed = new Promise((resolve) => terminal.onWriteParsed(resolve));
  output.write("\x1b[2J");
  assert.equal(output.hasBacklog, true);
  await parsed;
  assert.equal(output.hasBacklog, false);
});

test("xterm parses a split emoji and escape sequence with no renderer attached", async (t) => {
  const terminal = new Terminal({ cols: 80, rows: 4 });
  t.after(() => terminal.dispose());
  const output = new TerminalOutput(terminal, {});
  const size = 8192;
  const text = "\r".repeat(size - 1) + "🐈" + "\0".repeat(size - 2) + "\x1b[32mgreen";
  output.write(text);
  await new Promise((resolve) => terminal.write("!", resolve));
  const line = terminal.buffer.active.getLine(0);
  assert.equal(line.translateToString(true), "🐈green!");
  assert.equal(line.getCell(2).getFgColor(), 2);
});
