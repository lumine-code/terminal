const path = require("path");
const { EventEmitter } = require("node:events");
const rendererPtyModules = new WeakMap();

// The native constructor survives a package module-cache teardown. Keep its
// actual PTY dependencies together so a spec does not spy on a new module
// generation while the document is still creating elements from the old one.
function registerRendererPtyModule(Element, ptyModule) {
  if (!rendererPtyModules.has(Element)) rendererPtyModules.set(Element, ptyModule);
}

async function activatePackage() {
  addToPackagePaths();
  let promise = lumine.packages.activatePackage("terminal");
  lumine.hooks.trigger("core:loaded-shell-environment");
  return promise;
}

function addToPackagePaths() {
  let packagePath = path.resolve(__dirname, "..", "..");
  if (!lumine.packages.packageDirPaths.includes(packagePath)) {
    lumine.packages.packageDirPaths.push(packagePath);
  }
}

async function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function createMockWorkerProcess() {
  const worker = new EventEmitter();
  worker.stdin = new EventEmitter();
  worker.stdin.writable = true;
  worker.stdin.write = jasmine.createSpy("write");
  worker.stdin.end = jasmine.createSpy("end").and.callFake(() => {
    worker.stdin.writable = false;
  });
  worker.stdout = new EventEmitter();
  worker.stderr = new EventEmitter();
  // Specs send decoded protocol messages directly.
  worker.stdout.pipe = () => worker.stdout;
  worker.stderr.pipe = () => worker.stderr;
  worker.pid = 9;
  worker.exitCode = null;
  worker.signalCode = null;
  worker.once("exit", (code, signal) => {
    worker.exitCode = code;
    worker.signalCode = signal;
  });
  worker.kill = jasmine.createSpy("kill").and.callFake((signal = "SIGTERM") => {
    return worker.emit("exit", null, signal);
  });
  // Settle the host's boot deadline once it has attached its stdout listener.
  queueMicrotask(() => worker.stdout.emit("data", { type: "ready", payload: null }));
  return worker;
}

// Replace the PTY host's process spawning with a no-op so specs don't launch a
// real `node-pty` worker (which needs a native build). `Pty.start` still runs
// against a fake process, and the readiness promises resolve immediately. Any
// host left over from an earlier spec is released first, so each spec observes
// its own.
function stubPty() {
  const Element = customElements.get("terminal-view");
  const { Pty, PtyHost } = rendererPtyModules.get(Element) || require("../lib/pty");
  PtyHost.releaseShared();
  spyOn(PtyHost.prototype, "spawn").and.callFake(createMockWorkerProcess);
  spyOn(PtyHost.prototype, "whenBooted").and.returnValue(Promise.resolve());
  spyOn(Pty.prototype, "ready").and.returnValue(Promise.resolve());
  spyOn(Pty.prototype, "kill").and.returnValue(undefined);
}

module.exports = {
  activatePackage,
  addToPackagePaths,
  stubPty,
  createMockWorkerProcess,
  registerRendererPtyModule,
  wait,
};
