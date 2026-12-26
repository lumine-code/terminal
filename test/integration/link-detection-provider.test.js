const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const os = require("os");
const path = require("path");
const fs = require("node:fs");
const { pathToFileURL } = require("url");

const { Terminal } = require("@xterm/xterm");
const { LocalPathLinkProvider } = require("../../lib/link-detection/provider");
const pathParsing = require("../../lib/link-detection/path-parsing");

// xterm flushes its write buffer asynchronously.
async function write(terminal, data) {
  return new Promise((resolve) => terminal.write(data, resolve));
}

function provideLinks(provider, bufferLineNumber) {
  return new Promise((resolve) => provider.provideLinks(bufferLineNumber, resolve));
}

describe("LocalPathLinkProvider", () => {
  let terminal, fixtureDir, filePath, dirPath, spacedFilePath;

  beforeEach(async () => {
    terminal = new Terminal({ allowProposedApi: true, cols: 200 });

    fixtureDir = await fs.promises.mkdtemp(
      path.join(fs.realpathSync(os.tmpdir()), "terminal-link-detection-"),
    );
    filePath = path.join(fixtureDir, "notes.txt");
    dirPath = path.join(fixtureDir, "subdir");
    spacedFilePath = path.join(fixtureDir, "a file with spaces.txt");
    await fs.promises.writeFile(filePath, "hello");
    await fs.promises.mkdir(dirPath);
    await fs.promises.writeFile(spacedFilePath, "hello");
  });

  afterEach(async () => {
    terminal.dispose();
    await fs.promises.rm(fixtureDir, { recursive: true, force: true });
  });

  it("resolves an absolute path to an existing file", async () => {
    let provider = new LocalPathLinkProvider(
      terminal,
      () => undefined,
      () => {},
    );
    await write(terminal, filePath);
    let links = await provideLinks(provider, 1);
    assert.equal(links.length, 1);
    assert.equal(links[0].text, filePath);
  });

  it("resolves an absolute path to an existing directory", async (testContext) => {
    let activate = testContext.mock.fn();
    let provider = new LocalPathLinkProvider(terminal, () => undefined, activate);
    await write(terminal, dirPath);
    let links = await provideLinks(provider, 1);
    assert.equal(links.length, 1);
    links[0].activate({}, links[0].text);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        activate.mock.calls,
        [{}, dirPath, undefined, undefined],
      ),
    );
  });

  it("keeps a symlinked path as the activation target", async (testContext) => {
    let linkPath = path.join(fixtureDir, "linked-dir");
    await fs.promises.symlink(dirPath, linkPath, process.platform === "win32" ? "junction" : "dir");
    let activate = testContext.mock.fn();
    let provider = new LocalPathLinkProvider(terminal, () => undefined, activate);
    await write(terminal, linkPath);
    let links = await provideLinks(provider, 1);
    links[0].activate({}, links[0].text);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        activate.mock.calls,
        [{}, linkPath, undefined, undefined],
      ),
    );
  });

  it("does not resolve a path that does not exist", async () => {
    let provider = new LocalPathLinkProvider(
      terminal,
      () => undefined,
      () => {},
    );
    await write(terminal, path.join(fixtureDir, "nope.txt"));
    let links = await provideLinks(provider, 1);
    assert.equal(links, undefined);
  });

  it("resolves a relative path against the provided cwd", async () => {
    // A bare filename with no `/` in it (e.g. `notes.txt`) isn't detected as
    // a path candidate at all by the underlying regex — there'd be no way
    // to distinguish it from an ordinary word. A `./`-prefixed or
    // `/`-containing relative path is what gets detected.
    let provider = new LocalPathLinkProvider(
      terminal,
      () => fixtureDir,
      () => {},
    );
    await write(terminal, "edit ./notes.txt now");
    let links = await provideLinks(provider, 1);
    assert.equal(links.length, 1);
    assert.equal(links[0].text, "./notes.txt");
  });

  it("resolves a file URI and a tilde-relative path", async (testContext) => {
    let provider = new LocalPathLinkProvider(
      terminal,
      () => undefined,
      () => {},
    );
    await write(terminal, pathToFileURL(filePath).href);
    assert.equal((await provideLinks(provider, 1)).length, 1);

    terminal.reset();
    const homedirResult = fixtureDir;
    testContext.mock.method(os, "homedir", () => homedirResult);
    await write(terminal, "~/notes.txt");
    assert.equal((await provideLinks(provider, 1)).length, 1);
  });

  it("does not resolve a relative path when no cwd is known and the file is not in the process cwd", async () => {
    let provider = new LocalPathLinkProvider(
      terminal,
      () => undefined,
      () => {},
    );
    await write(terminal, "edit ./notes.txt now");
    let links = await provideLinks(provider, 1);
    assert.equal(links, undefined);
  });

  it("strips a :line:col suffix and still resolves the underlying file", async () => {
    let provider = new LocalPathLinkProvider(
      terminal,
      () => undefined,
      () => {},
    );
    await write(terminal, `Error at ${filePath}:1:1 during build`);
    let links = await provideLinks(provider, 1);
    assert.equal(links.length, 1);
    assert.equal(links[0].text, `${filePath}:1:1`);
  });

  it("passes the parsed line and column through to activate", async (testContext) => {
    let activate = testContext.mock.fn();
    let provider = new LocalPathLinkProvider(terminal, () => undefined, activate);
    await write(terminal, `Error at ${filePath}:12:34 during build`);
    let links = await provideLinks(provider, 1);
    let event = {};
    links[0].activate(event, links[0].text);
    assert.ok(
      activate.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [event, filePath, 12, 34]),
      ),
    );
  });

  it("preserves a leading path's complete location before trailing prose", async (testContext) => {
    const activate = testContext.mock.fn();
    const provider = new LocalPathLinkProvider(terminal, () => undefined, activate);
    await write(terminal, `${filePath}:12:34  ordinary text`);
    const links = await provideLinks(provider, 1);
    const event = {};

    links[0].activate(event, links[0].text);

    assert.equal(links[0].text, `${filePath}:12:34`);
    assert.deepEqual(
      activate.mock.calls.map((call) => call.arguments),
      [[event, filePath, 12, 34]],
    );
  });

  it("activates a resolved file link with its absolute path", async (testContext) => {
    let activate = testContext.mock.fn();
    let provider = new LocalPathLinkProvider(terminal, () => undefined, activate);
    await write(terminal, filePath);
    let links = await provideLinks(provider, 1);
    let event = {};
    links[0].activate(event, links[0].text);
    assert.ok(
      activate.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [event, filePath, undefined, undefined]),
      ),
    );
  });

  it("falls back to the space-tolerant matchers for a spaced path with no other candidates", async () => {
    let provider = new LocalPathLinkProvider(
      terminal,
      () => undefined,
      () => {},
    );
    await write(terminal, spacedFilePath);
    let links = await provideLinks(provider, 1);
    assert.equal(links.length, 1);
    assert.equal(links[0].text, spacedFilePath);
  });

  it("prefers a full spaced diagnostic path over an existing shorter prefix", async () => {
    let prefixPath = path.join(fixtureDir, "a");
    await fs.promises.writeFile(prefixPath, "short");
    let diagnosticPath = path.join(fixtureDir, "a file with spaces.txt");
    let provider = new LocalPathLinkProvider(
      terminal,
      () => undefined,
      () => {},
    );
    await write(terminal, `${diagnosticPath}:12:3: error`);
    let links = await provideLinks(provider, 1);
    assert.equal(links.length, 1);
    assert.equal(links[0].text, `${diagnosticPath}:12:3`);
  });

  it("resolves a spaced path:line:column suffix at end of line", async () => {
    let provider = new LocalPathLinkProvider(
      terminal,
      () => undefined,
      () => {},
    );
    await write(terminal, `${spacedFilePath}:12:3`);
    let links = await provideLinks(provider, 1);
    assert.equal(links[0].text, `${spacedFilePath}:12:3`);
  });

  it("joins a path that wraps across buffer rows", async () => {
    terminal.dispose();
    terminal = new Terminal({ allowProposedApi: true, cols: 12 });
    let provider = new LocalPathLinkProvider(
      terminal,
      () => undefined,
      () => {},
    );
    await write(terminal, filePath);
    let links = await provideLinks(provider, 1);
    assert.equal(links.length, 1);
    assert.equal(links[0].text, filePath);
  });

  it("maps a link range after a wide character", async () => {
    let provider = new LocalPathLinkProvider(
      terminal,
      () => undefined,
      () => {},
    );
    await write(terminal, `界 ${filePath}`);
    let links = await provideLinks(provider, 1);
    assert.equal(links[0].range.start.x, 4);
  });

  it("caps filesystem validation work on a path-heavy line", async (testContext) => {
    let stat = testContext.mock.method(fs, "stat");
    let provider = new LocalPathLinkProvider(
      terminal,
      () => fixtureDir,
      () => {},
    );
    let candidates = Array.from({ length: 100 }, (_, index) => `./missing-${index}/file`).join(" ");
    await write(terminal, candidates);
    await provideLinks(provider, 1);
    assert.ok(stat.mock.callCount() <= 50);
  });

  it("returns no links when parsing fails unexpectedly", async (testContext) => {
    testContext.mock.method(pathParsing, "detectLinks", () => {
      throw new Error("parse failed");
    });
    let provider = new LocalPathLinkProvider(
      terminal,
      () => fixtureDir,
      () => {},
    );
    await write(terminal, `Error at ${filePath} during build`);
    assert.equal(await provideLinks(provider, 1), undefined);
  });

  it("returns undefined for a line with no path-like content", async () => {
    let provider = new LocalPathLinkProvider(
      terminal,
      () => undefined,
      () => {},
    );
    await write(terminal, "just some plain output");
    let links = await provideLinks(provider, 1);
    assert.equal(links, undefined);
  });
});
