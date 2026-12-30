const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Terminal } = require("@xterm/xterm");
const { TerminalOutput } = require("../../lib/terminal-output");

function session(t) {
  const pty = { pause: t.mock.fn(), resume: t.mock.fn() };
  const writes = [];
  const output = new TerminalOutput(
    { write: (text, parsed) => writes.push({ text, parsed }) },
    pty,
  );
  return { pty, writes, output };
}

test("forwards short prompts immediately and checks progress across many small writes", (t) => {
  const { output, writes, pty } = session(t);
  output.write("$ ");
  assert.deepEqual(writes, [{ text: "$ ", parsed: undefined }]);
  for (let i = 0; i < 160; i++) output.write("a".repeat(1024));
  assert.equal(pty.pause.mock.callCount(), 1);
  // Some output was already in transit when the worker was paused.
  output.write("b".repeat(8192));
  assert.equal(pty.pause.mock.callCount(), 1);
  for (const { parsed } of writes.slice(0, 100)) parsed?.();
  assert.equal(pty.resume.mock.callCount(), 0);
  for (let i = 100; i < writes.length; i++) writes[i].parsed?.();
  assert.equal(pty.resume.mock.callCount(), 1);
  assert.equal(
    writes.map(({ text }) => text).join(""),
    "$ " + "a".repeat(160 * 1024) + "b".repeat(8192),
  );
});

test("a single oversized redraw drains in order even if the PTY exits mid-batch", (t) => {
  const { output, writes, pty } = session(t);
  const chunks = ["before", "x".repeat(512 * 1024), "after"];
  for (const chunk of chunks) output.write(chunk);
  output.write("more");
  assert.equal(pty.pause.mock.callCount(), 1);
  pty.destroyed = true;
  let pending = 0;
  let next = 0;
  for (const { text, parsed } of writes) {
    while (next < writes.length) pending += writes[next++].text.length;
    assert.ok(pending < 150 * 1024);
    pending -= text.length;
    parsed?.();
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
  for (const { parsed } of retired.writes) parsed?.();
  assert.equal(retired.pty.resume.mock.callCount(), 0);
  assert.equal(current.pty.resume.mock.callCount(), 0);
  for (const { parsed } of current.writes) parsed?.();
  assert.equal(current.pty.resume.mock.callCount(), 1);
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
