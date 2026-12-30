const childProcess = require("node:child_process");
const timers = require("node:timers");
const { describe, beforeEach, afterEach, it } = require("node:test");
const { EventEmitter } = require("node:events");
const { Pty, PtyHost } = require("../../lib/pty");
const { createMockWorkerProcess } = require("../helpers");
const assert = require("node:assert/strict");

describe("Pty", () => {
  let workerProcesses;

  function spawnMessages(workerProcess) {
    return globalThis
      .callArgs(workerProcess.stdin.write)
      .map(([raw]) => JSON.parse(raw))
      .filter((message) => message.type === "spawn");
  }

  beforeEach((testContext) => {
    workerProcesses = [];
    PtyHost.releaseShared();
    testContext.mock.method(PtyHost.prototype, "spawn", () => {
      let workerProcess = createMockWorkerProcess();
      workerProcesses.push(workerProcess);
      return workerProcess;
    });
    testContext.mock.method(Pty.prototype, "ready", async () => {});
  });

  afterEach(() => {
    PtyHost.releaseShared();
  });

  // Booting a host costs a whole Node startup and depends on nothing about the
  // shell, so a caller must be able to pay it before it knows the cwd or the
  // environment.
  it("attaches to a host without being told which shell to run", async () => {
    let pty = new Pty();
    await pty.booted();
    assert.ok(PtyHost.prototype.spawn.mock.callCount() > 0);
    assert.equal(pty.launched, false);
    assert.equal(spawnMessages(workerProcesses[0]).length, 0);
  });

  it("asks for the shell when ::launch is called", async () => {
    let pty = new Pty();
    await pty.launch({ file: "sh", args: [], options: {} });
    assert.equal(pty.launched, true);
    let [spawned] = spawnMessages(workerProcesses[0]);
    assert.equal(spawned.payload.file, "sh");
    // Every message carries the session it belongs to, which is what lets one
    // worker serve several terminals.
    assert.equal(spawned.id, pty.id);
  });

  // `start` decides whether to launch the shell it was constructed with only
  // after awaiting the boot, by which point a caller may have launched one
  // itself. Asking twice runs two shells inside the one terminal, which reads
  // as the output arriving doubled and landing in the wrong places.
  it("runs one shell when ::launch races the boot it was constructed with", async () => {
    let pty = new Pty({ file: "sh", args: [], options: {} });
    await pty.launch({ file: "sh", args: [], options: {} });
    // Let `start` resume past its own await and reach its launch decision.
    await null;
    await null;

    assert.equal(spawnMessages(workerProcesses[0]).length, 1);
  });

  describe("host sharing", () => {
    it("settles a session closed before boot without cancelling a sibling", async () => {
      const first = new Pty();
      const second = new Pty();
      const booted = first.booted();
      first.kill();
      await assert.rejects(
        booted,
        (error) => error instanceof Error && /closed before readiness/.test(error.message),
      );
      await second.booted();
      assert.equal(second.host.destroyed, false);
    });

    it("settles every first-output waiter on close and ignores writes from the old session", async () => {
      Pty.prototype.ready.mock.restore();
      const session = new Pty();
      const launching = session.launch({ file: "mock" });
      await session.booted();
      const waiting = session.ready();
      session.kill();
      const writes = session.process.stdin.write.mock.callCount();
      session.write("late");
      session.resize(120, 40);
      assert.equal(session.process.stdin.write.mock.callCount(), writes);
      await assert.rejects(
        waiting,
        (error) => error instanceof Error && /closed before readiness/.test(error.message),
      );
      await assert.rejects(
        launching,
        (error) => error instanceof Error && /closed before readiness/.test(error.message),
      );
    });

    it("shares one launch and detaches the exited shell before later host messages", async (testContext) => {
      const session = new Pty();
      const first = session.launch({ file: "one" });
      const second = session.launch({ file: "two" });
      assert.equal(first, second);
      await first;
      const messages = spawnMessages(session.process);
      assert.equal(messages.length, 1);
      assert.equal(messages[0].payload.file, "one");
      const exited = testContext.mock.fn();
      const data = testContext.mock.fn();
      session.onExit(exited);
      session.onData(data);
      const emit = (type, payload) =>
        session.process.stdout.emit("data", { id: session.id, type, payload });
      emit("exit", { exitCode: 0 });
      emit("exit", { exitCode: 1 });
      emit("data", "late");
      assert.deepEqual(globalThis.callArgs(exited), [[0]]);
      assert.equal(data.mock.callCount(), 0);
      assert.equal(session.destroyed, true);
      assert.equal(session.host.destroyed, false);
    });

    it("acknowledges checkpoints only on their own session after delivery and parser pause", async (t) => {
      const first = new Pty();
      const second = new Pty();
      await Promise.all([first.booted(), second.booted()]);
      const host = t.mock.method(first.host, "send", () => {});
      first.onData(() => first.pause());
      const send = (session, checkpoint) =>
        first.process.stdout.emit("data", {
          type: "data",
          id: session.id,
          payload: "text",
          checkpoint,
        });
      send(second);
      send(first, 1);
      send(second, 2);
      assert.deepEqual(globalThis.callArgs(host), [
        [{ type: "pause", payload: null, id: first.id }],
        [{ type: "ack", payload: 1, id: first.id }],
        [{ type: "ack", payload: 2, id: second.id }],
      ]);
    });

    it("does not acknowledge output on a route retired by its data callback", async (t) => {
      const session = new Pty();
      await session.booted();
      const host = t.mock.method(session.host, "send", () => {});
      session.onData(() => session.kill());
      session.process.stdout.emit("data", {
        id: session.id,
        type: "data",
        payload: "a",
        checkpoint: 1,
      });
      assert.equal(host.mock.callCount(), 0);
    });

    it("runs every session on one worker by default", async () => {
      let first = new Pty();
      let second = new Pty();
      await Promise.all([first.booted(), second.booted()]);

      assert.equal(workerProcesses.length, 1);
      assert.equal(first.host, second.host);
      assert.notEqual(first.id, second.id);
    });

    it("gives a session its own worker when asked", async () => {
      let shared = new Pty();
      let isolated = new Pty(undefined, { dedicated: true });
      await Promise.all([shared.booted(), isolated.booted()]);

      assert.equal(workerProcesses.length, 2);
      assert.notEqual(isolated.host, shared.host);
    });

    // Killing one terminal must leave the others alone, which is the whole
    // hazard of sharing a process between them.
    it("keeps the shared worker alive when one session is killed", async () => {
      let first = new Pty();
      let second = new Pty();
      await Promise.all([first.launch({ file: "sh" }), second.launch({ file: "sh" })]);

      first.kill();

      assert.equal(first.host.destroyed, false);
      assert.equal(workerProcesses[0].stdin.end.mock.callCount(), 0);
      assert.equal(second.host.destroyed, false);
    });

    // A worker of its own has nothing left to do once its one session is gone,
    // and the worker only exits when its stdin closes.
    it("ends a dedicated worker once its session is killed", async () => {
      let pty = new Pty(undefined, { dedicated: true });
      await pty.launch({ file: "sh" });

      pty.kill();

      assert.equal(pty.host.destroyed, true);
      assert.ok(workerProcesses[0].stdin.end.mock.callCount() > 0);
    });

    it("ends the shared worker when it is released", async () => {
      let pty = new Pty();
      await pty.booted();

      PtyHost.releaseShared();

      assert.equal(pty.host.destroyed, true);
      assert.ok(workerProcesses[0].stdin.end.mock.callCount() > 0);
    });
  });

  // A worker can die on its own; `error` on the child process covers only a
  // spawn that never happened. A host that does not notice goes on reporting
  // itself as booted, and every terminal opened afterwards writes its `spawn`
  // into a closed stdin and waits out the readiness timeout instead.
  describe("a worker that dies", () => {
    it("allocates a fresh host when an error handler immediately reopens a session", async () => {
      const old = new Pty();
      await old.booted();
      let replacement;
      old.onError(() => {
        replacement = new Pty();
      });
      old.process.emit("exit", 1, null);
      await replacement.booted();
      assert.notEqual(replacement.host, old.host);
      assert.equal(replacement.destroyed, false);
      assert.equal(replacement.host.destroyed, false);
    });

    it("stops being handed to new sessions", async () => {
      let pty = new Pty();
      await pty.booted();
      assert.equal(PtyHost.hasShared(), true);

      pty.process.emit("exit", 1, null);

      assert.equal(pty.host.destroyed, true);
      assert.equal(PtyHost.hasShared(), false);
      assert.equal(pty.process.kill.mock.callCount(), 0);

      let next = new Pty();
      await next.booted();
      assert.equal(workerProcesses.length, 2);
      assert.notEqual(next.host, pty.host);
    });

    it("tells every session running on it", async () => {
      let first = new Pty();
      let second = new Pty();
      await Promise.all([first.booted(), second.booted()]);
      let errors = [];
      first.onError((error) => errors.push(error));
      second.onError((error) => errors.push(error));

      first.process.emit("exit", 1, null);

      assert.equal(errors.length, 2);
      assert.ok(errors[0].message.includes("code 1"));
    });

    // The worker's crash handler writes its diagnostic to stderr and exits at
    // once, so this is the only account of what went wrong.
    it("reports what the worker wrote before it died", async () => {
      let pty = new Pty();
      await pty.booted();
      let error;
      pty.onError((e) => (error = e));

      pty.process.stderr.emit("data", {
        type: "stderr",
        payload: '{"message":"read EIO"}',
      });
      pty.process.emit("exit", 1, null);

      assert.ok(error.message.includes("read EIO"));
    });

    // Deliberate teardown ends the process too, and has nothing to report.
    it("stays quiet when the host was ended on purpose", async () => {
      let pty = new Pty();
      await pty.booted();
      let errors = [];
      pty.onError((error) => errors.push(error));

      PtyHost.releaseShared();
      pty.process.emit("exit", 0, null);

      assert.equal(errors.length, 0);
    });
  });

  // `node-pty` leaves the shell's children running on Windows, so killing a
  // session has to sweep them itself.
  describe("killing a session on Windows", () => {
    let savedPlatform = process.platform;

    beforeEach(() => {
      Object.defineProperty(process, "platform", { value: "win32" });
    });

    afterEach(() => {
      Object.defineProperty(process, "platform", { value: savedPlatform });
    });

    async function launchedPty(pid = 4242, hostOptions) {
      let pty = new Pty(undefined, hostOptions);
      await pty.launch({ file: "cmd.exe" });
      // What the shell reports once it is running, and the root of the tree
      // the sweep is about.
      pty.meta.pid = pid;
      return pty;
    }

    function killMessages(worker) {
      return globalThis
        .callArgs(worker.stdin.write)
        .map(([raw]) => JSON.parse(raw))
        .filter((message) => message.type === "kill");
    }

    // A program that spawns its own helpers leaves more than one level behind,
    // which is as much as enumerating the shell's own children ever reached.
    it("takes the whole tree beneath the shell and ignores a nonzero helper exit", async (testContext) => {
      let pty = await launchedPty();
      let sibling = await launchedPty(4243);
      const helper = new EventEmitter();
      const spawn = testContext.mock.method(childProcess, "spawn", () => {
        pty.kill();
        pty.forceKill();
        return helper;
      });
      const report = testContext.mock.method(require("../../lib/log"), "error", () => {});
      const data = testContext.mock.fn();
      pty.onData(data);

      pty.kill();
      assert.equal(pty.destroyed, true);
      assert.deepEqual(killMessages(pty.process), []);
      pty.process.stdout.emit("data", { type: "data", id: pty.id, payload: "late" });
      assert.equal(data.mock.callCount(), 0);
      helper.emit("close", 1, null);

      assert.deepEqual(globalThis.callArgs(spawn), [
        ["taskkill", ["/PID", "4242", "/T", "/F"], { windowsHide: true, stdio: "ignore" }],
      ]);
      assert.deepEqual(killMessages(pty.process), [{ type: "kill", id: pty.id, payload: {} }]);
      assert.equal(sibling.destroyed, false);
      assert.equal(sibling.host.destroyed, false);
      assert.equal(report.mock.callCount(), 0);
      sibling.forceKill();
    });

    it("retires an active session when its shared host ends and waits for every sweep", async (testContext) => {
      const first = await launchedPty();
      const second = await launchedPty(4243);
      const firstHelper = new EventEmitter();
      const secondHelper = new EventEmitter();
      const workers = [firstHelper, secondHelper];
      testContext.mock.method(childProcess, "spawn", () => workers.shift());
      const oldWorker = first.process;

      first.kill();
      assert.equal(second.destroyed, false);
      PtyHost.releaseShared();
      assert.equal(second.destroyed, true);
      assert.equal(first.host.destroyed, true);
      assert.equal(oldWorker.stdin.end.mock.callCount(), 0);
      assert.equal(oldWorker.kill.mock.callCount(), 0);

      const next = new Pty();
      await next.booted();
      assert.notEqual(next.host, first.host);

      firstHelper.emit("close", 0, null);
      assert.deepEqual(killMessages(oldWorker), [{ type: "kill", id: first.id, payload: {} }]);
      assert.equal(oldWorker.kill.mock.callCount(), 0);
      secondHelper.emit("close", 0, null);
      assert.deepEqual(killMessages(oldWorker), [
        { type: "kill", id: first.id, payload: {} },
        { type: "kill", id: second.id, payload: {} },
      ]);
      assert.equal(oldWorker.stdin.end.mock.callCount(), 1);
      assert.equal(oldWorker.kill.mock.callCount(), 1);
      assert.equal(next.host.destroyed, false);
    });

    it("stops a stuck sweep and releases a dedicated worker at the deadline", async (testContext) => {
      const pty = await launchedPty(4242, { dedicated: true });
      const helper = new EventEmitter();
      helper.kill = testContext.mock.fn();
      const spawnResult = helper;
      testContext.mock.method(childProcess, "spawn", () => spawnResult);
      const timer = { unref() {} };
      const setTimeoutResult = timer;
      const schedule = testContext.mock.method(timers, "setTimeout", () => setTimeoutResult);
      const cancel = testContext.mock.method(timers, "clearTimeout", () => {});

      pty.kill();
      assert.equal(pty.destroyed, true);
      assert.equal(pty.process.kill.mock.callCount(), 0);
      assert.deepEqual(killMessages(pty.process), []);

      const deadlines = globalThis
        .callArgs(schedule)
        .filter(([, milliseconds]) => milliseconds === 2000);
      assert.equal(deadlines.length, 1);
      deadlines[0]?.[0]();
      globalThis.assertCalledWith(cancel, timer);
      assert.equal(helper.kill.mock.callCount(), 1);
      assert.equal(pty.process.kill.mock.callCount(), 1);
      helper.emit("close", 0, null);
      assert.deepEqual(killMessages(pty.process), [{ type: "kill", id: pty.id, payload: {} }]);
      assert.equal(pty.process.kill.mock.callCount(), 1);
    });

    it("keeps a shared worker through a failed sweep until its other session closes", async (testContext) => {
      const first = await launchedPty();
      const second = await launchedPty(4243);
      const worker = first.process;
      const helper = new EventEmitter();
      const spawn = testContext.mock.method(childProcess, "spawn", (_, args) => {
        if (args[1] === "4242") throw new Error("ENOENT");
        return helper;
      });

      PtyHost.releaseShared();
      assert.equal(spawn.mock.callCount(), 2);
      assert.deepEqual(killMessages(worker), [{ type: "kill", id: first.id, payload: {} }]);
      assert.equal(worker.stdin.end.mock.callCount(), 0);
      assert.equal(worker.kill.mock.callCount(), 0);

      helper.emit("close", 0, null);
      assert.deepEqual(
        killMessages(worker).map((message) => message.id),
        [first.id, second.id],
      );
      assert.equal(worker.stdin.end.mock.callCount(), 1);
      assert.equal(worker.kill.mock.callCount(), 1);
      assert.equal(spawn.mock.callCount(), 2);
    });

    it("leaves the tree alone on every other platform", async (testContext) => {
      let pty = await launchedPty();
      Object.defineProperty(process, "platform", { value: "linux" });
      const spawn = testContext.mock.method(childProcess, "spawn", () => {});

      pty.kill();

      assert.equal(spawn.mock.callCount(), 0);
    });

    // Without a shell there is no tree, and a sweep with no root is a
    // `taskkill` aimed at nothing.
    it("sweeps nothing when the shell never reported a pid", async (testContext) => {
      let pty = await launchedPty();
      delete pty.meta.pid;
      const spawn = testContext.mock.method(childProcess, "spawn", () => {});

      pty.kill();

      assert.equal(spawn.mock.callCount(), 0);
    });

    it("does not sweep a PID after the worker reports that the shell exited", async (testContext) => {
      const pty = await launchedPty();
      const spawn = testContext.mock.method(childProcess, "spawn", () => {});
      pty.handleMessage({ type: "exit", payload: { exitCode: 0 } });

      pty.kill();

      assert.equal(spawn.mock.callCount(), 0);
      assert.equal(pty.destroyed, true);
    });

    it("survives a sweep that cannot be spawned", async (testContext) => {
      let pty = await launchedPty();
      testContext.mock.method(childProcess, "spawn", () => {
        throw new Error("ENOENT");
      });

      assert.doesNotThrow(() => pty.kill());
      assert.equal(pty.destroyed, true);
    });

    it("reports an asynchronous helper launch failure after closing the session", async (testContext) => {
      let pty = await launchedPty();
      const helper = new EventEmitter();
      const failure = new Error("ENOENT");
      const spawnResult2 = helper;
      testContext.mock.method(childProcess, "spawn", () => spawnResult2);
      const report = testContext.mock.method(require("../../lib/log"), "error", () => {});

      pty.kill();
      assert.equal(pty.destroyed, true);
      helper.emit("error", failure);
      helper.emit("close", -1, null);

      assert.deepEqual(globalThis.callArgs(report), [
        ["Failed to sweep the terminal's descendants:", failure],
      ]);
    });
  });
});
