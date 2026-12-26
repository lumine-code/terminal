const fs = require("node:fs");
const path = require("node:path");
const { TerminalElement } = require("../lib/element");
const { TerminalModel } = require("../lib/model");
const { Pty, PtyHost } = require("../lib/pty");
const {
  activatePackage,
  createMockWorkerProcess,
  registerRendererPtyModule,
} = require("./helpers");

registerRendererPtyModule(TerminalElement, { Pty, PtyHost });

async function prepareTerminal(t) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  t.after(() => Object.defineProperty(process, "platform", descriptor));
  const { mainModule } = await activatePackage();
  if (!lumine.shellEnvironmentLoaded) await lumine.updateProcessEnvAndTriggerHooks();
  // Each test owns a fresh fake host. The renderer keeps its registered
  // constructor and PTY module across package activations.
  PtyHost.releaseShared();
  t.mock.method(PtyHost.prototype, "spawn", createMockWorkerProcess);
  t.mock.method(Pty.prototype, "ready", async () => {});
  t.mock.method(Pty.prototype, "kill", () => {});
  for (const method of ["openExternal", "openPath", "showItemInFolder"])
    t.mock.method(lumine.shell, method, () => {});
  return mainModule;
}

function workingDirectory() {
  return fs.mkdtempSync(path.join(lumine.getConfigDirPath(), "terminal-"));
}

// Configuration and link routing only need a connected custom element.
function bareElement(t) {
  const element = TerminalElement.create();
  t.after(() => {
    element.destroy();
    element.remove();
  });
  return element;
}

async function createUnstartedElement(t, uri = "terminal://some-session-id/") {
  const model = new TerminalModel({ uri, terminals: new Set() });
  await model.ready();
  model.pane = {
    removeItem: t.mock.fn(),
    getActiveItem: t.mock.fn(),
    destroyItem: t.mock.fn(),
  };
  const element = bareElement(t);
  await element.initialize(model);
  return element;
}

async function createElement(t, uri) {
  const element = await createUnstartedElement(t, uri);
  await element.createTerminal();
  globalThis.attachToDOM(element);
  return element;
}

const writeOutput = (terminal, text) => new Promise((resolve) => terminal.write(text, resolve));

module.exports = {
  prepareTerminal,
  bareElement,
  createUnstartedElement,
  createElement,
  workingDirectory,
  writeOutput,
};
