const { expect, test } = require("@playwright/test");
const { openLumine, closeLumine } = require("./helpers");

// A real PTY with deterministic echo and a finite producer. Delay only the
// producer's acknowledgements so the test needs no timing or FPS threshold.
const shell = `
process.stdin.setRawMode(true);
process.stdin.on("data", (chunk) => {
  if (chunk.toString() !== "!") return process.stdout.write("echo-" + chunk);
  const lines = Array.from({ length: 8000 }, (_, i) => "stream-row-" + i + "-end");
  process.stdout.write(lines.join("\\r\\n") + "\\r\\n", () => process.exit(0));
});
process.stdout.write("ready\\r\\n");
`;

test("a paused producer drains through exit without blocking a sibling's echo", async () => {
  const instance = await openLumine();
  const { page } = instance;
  try {
    await page.evaluate(
      async ({ file, code }) => {
        lumine.config.set("terminal.terminal.shell", file);
        lumine.config.set("terminal.terminal.args", ["-e", code]);
        lumine.config.set("terminal.behavior.leaveOpenAfterExit", true);
        const open = async () => {
          const item = await lumine.workspace.open("terminal://" + crypto.randomUUID() + "/", {
            location: "center",
          });
          await item.element.ready();
          return item.element;
        };
        const busy = await open();
        const interactive = await open();
        const host = busy.pty.host;
        if (host !== interactive.pty.host) throw new Error("expected the shared terminal host");
        const held = [];
        const send = host.send.bind(host);
        host.send = (message) => {
          if (message.id === busy.pty.id && message.type === "ack") held.push(message);
          else send(message);
        };
        window.flowTest = {
          busy,
          interactive,
          held,
          release() {
            host.send = send;
            for (const message of held) send(message);
          },
          tail(element) {
            const buffer = element.terminal.buffer.active;
            return buffer.getLine(buffer.baseY + buffer.cursorY).translateToString(true);
          },
        };
        busy.pty.write("!");
      },
      { file: process.execPath, code: shell },
    );
    await expect.poll(() => page.evaluate(() => window.flowTest.held.length)).toBe(2);
    await page.keyboard.press("a");
    await expect
      .poll(() =>
        page.evaluate(() => {
          const { interactive, tail } = window.flowTest;
          return tail(interactive);
        }),
      )
      .toContain("echo-a");
    await page.evaluate(() => window.flowTest.release());
    await expect
      .poll(() =>
        page.evaluate(() => {
          const { busy, tail } = window.flowTest;
          return tail(busy);
        }),
      )
      .toContain("[Exited with code 0]");
    const rows = await page.evaluate(() => {
      const buffer = window.flowTest.busy.terminal.buffer.active;
      const lines = Array.from({ length: buffer.length }, (_, i) =>
        buffer.getLine(i).translateToString(true),
      );
      return lines.filter((line) => line.startsWith("stream-row-"));
    });
    expect(rows.length).toBe(8000);
    expect(rows.findIndex((line, i) => line !== "stream-row-" + i + "-end")).toBe(-1);
  } finally {
    await closeLumine(instance);
  }
});
