const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { Terminal } = require("@xterm/xterm");
const { ShellIntegrationAddon } = require("../../lib/shell-integration/addon");

// xterm flushes its write buffer asynchronously.
async function write(terminal, data) {
  return new Promise((resolve) => terminal.write(data, resolve));
}

describe("ShellIntegrationAddon", () => {
  let terminal, addon;

  beforeEach(() => {
    terminal = new Terminal({ allowProposedApi: true });
    addon = new ShellIntegrationAddon();
    terminal.loadAddon(addon);
  });

  afterEach(() => {
    terminal.dispose();
  });

  describe("Cwd", () => {
    it("reports a plain cwd", async (testContext) => {
      let spy = testContext.mock.fn();
      addon.onDidChangeCwd(spy);
      await write(terminal, "\x1b]633;P;Cwd=/Users/andrew/code\x07");
      assert.ok(
        spy.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["/Users/andrew/code"])),
      );
    });

    it("unescapes semicolons, backslashes, and control characters", async (testContext) => {
      let spy = testContext.mock.fn();
      addon.onDidChangeCwd(spy);
      // A path like `/tmp/a;b\c` would be escaped by `__lumine_escape_value`
      // as `/tmp/a\x3bb\\c`.
      await write(terminal, "\x1b]633;P;Cwd=/tmp/a\\x3bb\\\\c\x07");
      assert.ok(spy.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["/tmp/a;b\\c"])));
    });

    it("ignores properties other than Cwd", async (testContext) => {
      let spy = testContext.mock.fn();
      addon.onDidChangeCwd(spy);
      await write(terminal, "\x1b]633;P;IsWindows=True\x07");
      assert.equal(spy.mock.callCount(), 0);
    });

    it("does not throw on a malformed property sequence", async () => {
      await write(terminal, "\x1b]633;P;NotAKeyValuePair\x07");
      // No assertion beyond "didn't throw" — reaching this line is the point.
    });
  });

  it("reports the start of a prompt", async (testContext) => {
    let spy = testContext.mock.fn();
    addon.onDidStartPrompt(spy);
    await write(terminal, "\x1b]633;A\x07");
    assert.ok(spy.mock.callCount() > 0);
  });

  describe("command detection", () => {
    const NONCE = "test-nonce";

    beforeEach(() => {
      addon.setNonce(NONCE);
    });

    it("reports a command as it executes, with its command line and last-known cwd", async (testContext) => {
      let spy = testContext.mock.fn();
      addon.onDidExecuteCommand(spy);

      await write(terminal, "\x1b]633;P;Cwd=/Users/andrew/code\x07");
      await write(terminal, `\x1b]633;E;npm run build;${NONCE}\x07`);
      await write(terminal, "\x1b]633;C\x07");

      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          spy.mock.calls,
          [
            {
              commandLine: "npm run build",
              cwd: "/Users/andrew/code",
              exitCode: undefined,
            },
          ],
        ),
      );
    });

    it("does not attribute a command line when the nonce is missing", async (testContext) => {
      let spy = testContext.mock.fn();
      addon.onDidExecuteCommand(spy);

      await write(terminal, "\x1b]633;E;npm run build\x07");
      await write(terminal, "\x1b]633;C\x07");

      assert.equal(spy.mock.calls[0].arguments[0].commandLine, undefined);
    });

    it("does not attribute a command line when the nonce does not match", async (testContext) => {
      let spy = testContext.mock.fn();
      addon.onDidExecuteCommand(spy);

      await write(terminal, "\x1b]633;E;npm run build;some-other-nonce\x07");
      await write(terminal, "\x1b]633;C\x07");

      assert.equal(spy.mock.calls[0].arguments[0].commandLine, undefined);
    });

    it("does not attribute a command line before a nonce has been configured", async (testContext) => {
      let freshAddon = new ShellIntegrationAddon();
      terminal.loadAddon(freshAddon);
      let spy = testContext.mock.fn();
      freshAddon.onDidExecuteCommand(spy);

      await write(terminal, `\x1b]633;E;npm run build;${NONCE}\x07`);
      await write(terminal, "\x1b]633;C\x07");

      assert.equal(spy.mock.calls[0].arguments[0].commandLine, undefined);
    });

    it("reports a finished command with its exit code", async (testContext) => {
      let spy = testContext.mock.fn();
      addon.onDidFinishCommand(spy);

      await write(terminal, `\x1b]633;E;npm run build;${NONCE}\x07`);
      await write(terminal, "\x1b]633;C\x07");
      await write(terminal, "\x1b]633;D;1\x07");

      let reported = spy.mock.calls[0].arguments[0];
      assert.equal(reported.commandLine, "npm run build");
      assert.equal(reported.exitCode, 1);
    });

    it("reports exitCode undefined when D carries no exit code", async (testContext) => {
      let spy = testContext.mock.fn();
      addon.onDidFinishCommand(spy);

      await write(terminal, `\x1b]633;E;true;${NONCE}\x07`);
      await write(terminal, "\x1b]633;C\x07");
      await write(terminal, "\x1b]633;D\x07");

      assert.equal(spy.mock.calls[0].arguments[0].exitCode, undefined);
    });

    it("does not fire onDidFinishCommand for a D with no matching C", async (testContext) => {
      let spy = testContext.mock.fn();
      addon.onDidFinishCommand(spy);

      // The empty-Enter-press case: the shell's precmd hook still runs and
      // still emits D, but preexec (and so E/C) never fired.
      await write(terminal, "\x1b]633;D\x07");

      assert.equal(spy.mock.callCount(), 0);
    });

    it("starts a fresh command for each execution", async () => {
      let executed = [];
      let finished = [];
      addon.onDidExecuteCommand((command) => executed.push(command));
      addon.onDidFinishCommand((command) => finished.push(command));

      await write(terminal, `\x1b]633;E;first;${NONCE}\x07`);
      await write(terminal, "\x1b]633;C\x07");
      await write(terminal, "\x1b]633;D;0\x07");

      await write(terminal, `\x1b]633;E;second;${NONCE}\x07`);
      await write(terminal, "\x1b]633;C\x07");
      await write(terminal, "\x1b]633;D;127\x07");

      assert.deepEqual(
        executed.map((c) => c.commandLine),
        ["first", "second"],
      );
      assert.deepEqual(
        finished.map((c) => [c.commandLine, c.exitCode]),
        [
          ["first", 0],
          ["second", 127],
        ],
      );
    });

    it("drops command and cwd state when a new PTY session supplies a nonce", async (testContext) => {
      let finished = testContext.mock.fn();
      let executed = testContext.mock.fn();
      addon.onDidFinishCommand(finished);
      addon.onDidExecuteCommand(executed);
      await write(terminal, "\x1b]633;P;Cwd=/old/session\x07");
      await write(terminal, `\x1b]633;E;old command;${NONCE}\x07`);
      await write(terminal, "\x1b]633;C\x07");

      addon.setNonce("new-nonce");
      await write(terminal, "\x1b]633;D;0\x07");
      await write(terminal, "\x1b]633;C\x07");

      assert.equal(finished.mock.callCount(), 0);
      assert.deepEqual(executed.mock.calls.at(-1).arguments[0], {
        commandLine: undefined,
        cwd: undefined,
        exitCode: undefined,
      });
    });
  });

  describe("unrecognized/unimplemented sequences", () => {
    it("does not throw for lifecycle letters not yet acted upon", async () => {
      for (let sequence of ["A", "B", "F", "G", "H", "I"]) {
        await write(terminal, `\x1b]633;${sequence}\x07`);
      }
    });

    it("does not throw for environment-reporting sequences", async () => {
      await write(terminal, "\x1b]633;EnvSingleStart;0;some-nonce\x07");
      await write(terminal, "\x1b]633;EnvSingleEntry;PATH;/usr/bin;some-nonce\x07");
      await write(terminal, "\x1b]633;EnvSingleEnd;some-nonce\x07");
      await write(terminal, "\x1b]633;EnvJson;{};some-nonce\x07");
    });
  });

  describe("dispose()", () => {
    it("stops handling sequences after disposal", async (testContext) => {
      let spy = testContext.mock.fn();
      addon.onDidChangeCwd(spy);
      addon.dispose();
      // The OSC handler is gone, so this sequence now falls through
      // unhandled rather than reaching our callback.
      await write(terminal, "\x1b]633;P;Cwd=/should/not/be/seen\x07");
      assert.equal(spy.mock.callCount(), 0);
    });
  });
});
