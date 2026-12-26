const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { parseMessages } = require("../../lib/pty-protocol");

describe("PTY message parsing", () => {
  it("preserves split UTF-8 and CRLF, and reads the last message without a line ending", async () => {
    const parser = parseMessages({ strict: false });
    const messages = Array.fromAsync(parser);
    const first = Buffer.from('{"payload":"zażółć 🙂\\n"}\r');
    const emoji = first.indexOf(Buffer.from("🙂"));
    parser.write(first.subarray(0, emoji + 2));
    parser.write(first.subarray(emoji + 2));
    parser.end('\n\r\nplain text diagnostic\n{"type":"exit"}');

    assert.deepEqual(await messages, [{ payload: "zażółć 🙂\n" }, { type: "exit" }]);
  });

  it("skips empty lines in strict mode", async () => {
    const parser = parseMessages();
    const messages = Array.fromAsync(parser);
    parser.end('\n\r\n{"type":"ready"}\n');

    assert.deepEqual(await messages, [{ type: "ready" }]);
  });

  for (const ending of ["\n", ""]) {
    it(`rejects an invalid ${ending ? "terminated" : "unterminated"} row in strict mode`, async () => {
      const parser = parseMessages();
      const messages = Array.fromAsync(parser);
      const diagnostic = "x".repeat(60);
      parser.end(diagnostic + ending);

      await assert.rejects(messages, {
        message: `Could not parse row ${diagnostic.slice(0, 50)}...`,
      });
    });
  }
});
