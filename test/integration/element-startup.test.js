const { describe, beforeEach, it } = require("node:test");
const { TerminalElement } = require("../../lib/element");
const { Pty, PtyHost } = require("../../lib/pty");
const { prepareTerminal, createUnstartedElement, createElement } = require("../element-fixture");
const assert = require("node:assert/strict");

describe("TerminalElement startup", () => {
  beforeEach(async (t) => {
    await prepareTerminal(t);
  });

  describe("createTerminal()", () => {
    describe("initialized resources", () => {
      let element;
      beforeEach(async (t) => {
        element = await createElement(t);
      });
      it("creates a terminal object", () => {
        assert.ok(element.terminal);
      });

      it("creates a pty instance", () => {
        assert.ok(element.pty);
      });

      // The worker is booted at the top of `#createTerminal` so its startup runs
      // alongside xterm's, and `restartPtyProcess` adopts it rather than booting
      // a second one. Two workers here would mean the head start was thrown away
      // and a ~100MB process leaked with it.
      it("boots exactly one worker for the terminal it creates", () => {
        assert.equal(PtyHost.prototype.spawn.mock.callCount(), 1);
        assert.equal(element.pty.launched, true);
      });
    });
    it("coalesces concurrent creation", async (testContext) => {
      const { promise: environment, resolve: resolveEnvironment } = Promise.withResolvers();
      let candidate = await createUnstartedElement(testContext);
      testContext.mock.method(candidate, "waitForShellEnvironment", () => environment);

      let first = candidate.createTerminal();
      let second = candidate.createTerminal();
      assert.equal(second, first);

      resolveEnvironment();
      await first;
      assert.ok(candidate.terminal);
      assert.equal(candidate.pty.launched, true);
    });

    it("cleans up a booting worker after rejection and allows retry", async (testContext) => {
      let candidate = await createUnstartedElement(testContext);
      const attempt = testContext.mock.method(candidate, "waitForShellEnvironment", async () => {});
      attempt.mock.mockImplementationOnce(async () => {
        throw new Error("environment failed");
      });
      let killsBefore = Pty.prototype.kill.mock.callCount();

      await assert.rejects(
        candidate.createTerminal(),
        (error) => error instanceof Error && error.message === "environment failed",
      );
      assert.equal(Pty.prototype.kill.mock.callCount(), killsBefore + 1);

      await candidate.createTerminal();
      assert.ok(candidate.terminal);
      assert.equal(candidate.pty.launched, true);
    });

    it("disposes a partially-created xterm and allows retry after a late rejection", async (testContext) => {
      let candidate = await createUnstartedElement(testContext);
      let attempts = 0;
      testContext.mock.method(candidate, "getEnvForLaunch", async () => {
        if (attempts++ === 0) throw new Error("environment launch failed");
        return candidate.getEnv();
      });

      await assert.rejects(
        candidate.createTerminal(),
        (error) => error instanceof Error && error.message === "environment launch failed",
      );
      assert.equal(candidate.terminal, undefined);

      await candidate.createTerminal();
      assert.ok(candidate.terminal);
      assert.equal(candidate.pty.launched, true);
    });

    it("does not create resources after being destroyed while waiting", async (testContext) => {
      const { promise: environment, resolve: resolveEnvironment } = Promise.withResolvers();
      let candidate = await createUnstartedElement(testContext);
      testContext.mock.method(candidate, "waitForShellEnvironment", () => environment);

      let creating = candidate.createTerminal();
      candidate.destroy();
      resolveEnvironment();
      await creating;

      assert.equal(candidate.terminal, undefined);
      assert.equal(candidate.pty, undefined);
    });

    it("loads xterm while shell setup waits and creates nothing after import retirement", async (testContext) => {
      const runtime = await TerminalElement.loadXtermRuntime();
      const { promise: pendingRuntime, resolve: releaseRuntime } = Promise.withResolvers();
      const { promise: environment, resolve: releaseEnvironment } = Promise.withResolvers();
      const { promise: importing, resolve: entered } = Promise.withResolvers();
      const load = testContext.mock.method(TerminalElement, "loadXtermRuntime", () => {
        entered();
        return pendingRuntime;
      });
      const candidate = await createUnstartedElement(testContext);
      testContext.mock.method(candidate, "waitForShellEnvironment", () => environment);
      const kills = Pty.prototype.kill.mock.callCount();
      const creating = candidate.createTerminal();
      await importing;
      assert.equal(load.mock.callCount(), 1);
      assert.equal(candidate.waitForShellEnvironment.mock.callCount(), 1);
      candidate.destroy();
      releaseEnvironment();
      releaseRuntime(runtime);
      await creating;
      assert.equal(candidate.terminal, undefined);
      assert.equal(candidate.pty, undefined);
      assert.equal(Pty.prototype.kill.mock.callCount(), kills + 1);
    });

    it("cleans its booting worker after an import error and retries creation", async (testContext) => {
      const runtime = await TerminalElement.loadXtermRuntime();
      const candidate = await createUnstartedElement(testContext);
      const attempt = testContext.mock.method(
        TerminalElement,
        "loadXtermRuntime",
        async () => runtime,
      );
      attempt.mock.mockImplementationOnce(async () => {
        throw new Error("xterm import failed");
      });
      const kills = Pty.prototype.kill.mock.callCount();
      await assert.rejects(
        candidate.createTerminal(),
        (error) => error instanceof Error && error.message === "xterm import failed",
      );
      assert.equal(candidate.terminal, undefined);
      assert.equal(Pty.prototype.kill.mock.callCount(), kills + 1);
      await candidate.createTerminal();
      assert.ok(candidate.terminal);
      assert.equal(candidate.pty.launched, true);
    });

    it("keeps another terminal's pending runtime usable after one terminal closes", async (testContext) => {
      const runtime = await TerminalElement.loadXtermRuntime();
      const { promise: pending, resolve: release } = Promise.withResolvers();
      const { promise: importing, resolve: entered } = Promise.withResolvers();
      let callers = 0;
      testContext.mock.method(TerminalElement, "loadXtermRuntime", () => {
        if (++callers === 2) entered();
        return pending;
      });
      const first = await createUnstartedElement(testContext);
      const second = await createUnstartedElement(testContext);
      const firstCreation = first.createTerminal();
      const secondCreation = second.createTerminal();
      await importing;
      first.destroy();
      release(runtime);
      await Promise.all([firstCreation, secondCreation]);
      assert.equal(first.terminal, undefined);
      assert.equal(first.pty, undefined);
      assert.ok(second.terminal);
      assert.equal(second.pty.launched, true);
    });
  });
});
