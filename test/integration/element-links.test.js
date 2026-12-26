const { describe, beforeEach, afterEach, it } = require("node:test");
const { configSchema } = require("../../package.json");
const {
  prepareTerminal,
  bareElement,
  createUnstartedElement,
  createElement,
  workingDirectory,
} = require("../element-fixture");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("TerminalElement links and paths", () => {
  let element, tmpdir, mainModule;
  beforeEach(async (t) => {
    mainModule = await prepareTerminal(t);
    element = bareElement(t);
    globalThis.attachToDOM(element);
    tmpdir = workingDirectory();
  });

  describe("pathIsDirectory()", () => {
    for (const [description, args] of [
      ["path omitted", []],
      ["path is undefined", [undefined]],
      ["path is null", [null]],
      ["path is nonexistent directory", ["non-existent-dir"]],
    ]) {
      it("returns false when " + description, async () => {
        const paths = args.map((name) => (name == null ? name : path.join(tmpdir, name)));
        assert.equal(await element.pathIsDirectory(...paths), false);
      });
    }

    it("returns true when path is temp directory", async () => {
      let isDirectory = await element.pathIsDirectory(tmpdir);
      assert.equal(isDirectory, true);
    });
  });

  it("getCwd() returns the correct cwd", async (t) => {
    const modelElement = await createUnstartedElement(t);
    modelElement.model.cwd = tmpdir;
    assert.equal(await modelElement.getCwd(), tmpdir);
  });

  function provideLauncher(testContext) {
    const launcher = { open: testContext.mock.fn(async () => ({})), create: testContext.mock.fn() };
    const launcherLease = lumine.packages.serviceHub.provide("launcher", "1.0.0", launcher);
    return { launcher, launcherLease };
  }

  describe("activateLink()", () => {
    const { pathToFileURL, fileURLToPath } = require("url");
    const fs = require("node:fs/promises");
    const WEB_URI = "https://example.com/";
    let launcher, launcherLease, pane;

    beforeEach((testContext) => {
      ({ launcher, launcherLease } = provideLauncher(testContext));
      pane = lumine.workspace.getCenter().getActivePane();
      testContext.mock.method(lumine.workspace, "open", () => {});
    });

    afterEach(() => launcherLease.dispose());

    it("opens nothing and shows no notification on a plain click", async (testContext) => {
      testContext.mock.method(lumine.notifications, "addInfo", () => {});
      await element.activateLink({ ctrlKey: false, metaKey: false }, WEB_URI);
      assert.equal(lumine.notifications.addInfo.mock.callCount(), 0);
      assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    for (const platform of ["darwin", "linux", "win32"]) {
      it(`requires Alt and the primary button on ${platform}`, async () => {
        Object.defineProperty(process, "platform", { value: platform });
        for (const event of [
          { ctrlKey: true, button: 0 },
          { metaKey: true, button: 0 },
          { altKey: true, button: 1 },
          { altKey: true, button: 2 },
        ]) {
          assert.equal(await element.activateLink(event, WEB_URI), false);
        }
        assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
        assert.equal(await element.activateLink({ altKey: true, button: 0 }, WEB_URI), true);
        assert.deepEqual(globalThis.callArgs(lumine.shell.openExternal), [[WEB_URI]]);
      });
    }

    it("does not declare the obsolete link modifier settings", () => {
      assert.equal(configSchema.behavior.properties.requireModifierToOpenUrls, undefined);
      assert.equal(configSchema.advanced.properties.warnAboutModifierWhenOpeningUrls, undefined);
    });

    it("ignores saved settings that previously allowed plain clicks", async () => {
      lumine.config.set("terminal.behavior.requireModifierToOpenUrls", false);
      lumine.config.set("terminal.advanced.warnAboutModifierWhenOpeningUrls", false);
      assert.equal(await element.activateLink({ button: 0 }, WEB_URI), false);
      assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
      assert.equal(await element.activateLink({ altKey: true, button: 0 }, WEB_URI), true);
      assert.deepEqual(globalThis.callArgs(lumine.shell.openExternal), [[WEB_URI]]);
    });

    it("opens mailto links through the constrained external shell API", async () => {
      const uri = "mailto:issues@example.com";

      assert.equal(await element.activateLink({ altKey: true, button: 0 }, uri), true);
      globalThis.assertCalledWith(lumine.shell.openExternal, uri);
    });

    it("warns and rejects unsupported OSC 8 protocols", async (testContext) => {
      testContext.mock.method(lumine.notifications, "addWarning", () => {});

      assert.equal(
        await element.activateLink({ altKey: true, button: 0 }, "javascript:alert(1)"),
        false,
      );
      assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
      assert.deepEqual(globalThis.callArgs(lumine.notifications.addWarning), [
        ["Terminal cannot open this link protocol.", { detail: "javascript:", dismissable: true }],
      ]);
    });

    it("warns when the operating system cannot open a web link", async (testContext) => {
      const error = new Error("no browser");
      lumine.shell.openExternal.mock.mockImplementation(async () => {
        throw error;
      });
      testContext.mock.method(lumine.notifications, "addWarning", () => {});

      assert.equal(await element.activateLink({ altKey: true, button: 0 }, WEB_URI), false);
      assert.deepEqual(globalThis.callArgs(lumine.notifications.addWarning), [
        ["Terminal could not open the link.", { detail: error.message, dismissable: true }],
      ]);
    });

    it("chooses an opener for a file link", async () => {
      let filePath = path.join(tmpdir, "linked.txt");
      await fs.writeFile(filePath, "hello");
      let uri = pathToFileURL(filePath).href;
      assert.equal(await element.activateLink({ altKey: true, button: 0 }, uri), true);
      assert.deepEqual(globalThis.callArgs(launcher.open), [
        [
          {
            path: fileURLToPath(uri),
            pane,
          },
        ],
      ]);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
    });

    it("chooses an opener for a directory link", async () => {
      let uri = pathToFileURL(tmpdir).href;
      await element.activateLink({ altKey: true, button: 0 }, uri);
      assert.deepEqual(globalThis.callArgs(launcher.open), [
        [
          {
            path: tmpdir,
            pane,
          },
        ],
      ]);
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("chooses an opener for a symlinked directory without replacing its path", async () => {
      // macOS hands out a symlinked `$TMPDIR`, so this is the ordinary case
      // there rather than an exotic one. `junction` is what lets the symlink
      // be created on Windows without elevation; POSIX ignores the type.
      let target = path.join(tmpdir, "target-dir");
      let link = path.join(tmpdir, "link-to-dir");
      await fs.mkdir(target);
      await fs.symlink(target, link, "junction");
      let uri = pathToFileURL(link).href;
      await element.activateLink({ altKey: true, button: 0 }, uri);
      assert.deepEqual(globalThis.callArgs(launcher.open), [
        [
          {
            path: link,
            pane,
          },
        ],
      ]);
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("opens file links externally with Ctrl and Alt", async () => {
      const filePath = path.join(tmpdir, "linked.txt");
      await fs.writeFile(filePath, "hello");
      const uri = pathToFileURL(filePath).href;

      assert.equal(
        await element.activateLink({ ctrlKey: true, altKey: true, button: 0 }, uri),
        true,
      );

      assert.deepEqual(globalThis.callArgs(lumine.shell.openPath), [[fileURLToPath(uri)]]);
      assert.equal(launcher.open.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("keeps Ctrl and Alt web links in the system browser", async () => {
      assert.equal(
        await element.activateLink({ ctrlKey: true, altKey: true, button: 0 }, WEB_URI),
        true,
      );

      assert.deepEqual(globalThis.callArgs(lumine.shell.openExternal), [[WEB_URI]]);
      assert.equal(launcher.open.mock.callCount(), 0);
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
    });

    it("keeps Alt-Shift web links in the browser without revealing a filesystem path", async () => {
      assert.equal(
        await element.activateLink({ altKey: true, shiftKey: true, button: 0 }, WEB_URI),
        true,
      );

      assert.deepEqual(globalThis.callArgs(lumine.shell.openExternal), [[WEB_URI]]);
      assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
      assert.equal(launcher.open.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("keeps Shift and Ctrl-Shift web links inactive", async () => {
      for (const event of [
        { shiftKey: true, button: 0 },
        { ctrlKey: true, shiftKey: true, button: 0 },
      ]) {
        assert.equal(await element.activateLink(event, WEB_URI), false);
      }
      assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
      assert.equal(launcher.open.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("reveals an OSC 8 directory link with Alt and Shift", async () => {
      const uri = pathToFileURL(tmpdir).href;

      assert.equal(
        await element.activateLink({ altKey: true, shiftKey: true, button: 0 }, uri),
        true,
      );

      assert.deepEqual(globalThis.callArgs(lumine.shell.showItemInFolder), [[tmpdir]]);
      assert.equal(launcher.open.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("ignores a file link whose path does not exist", async () => {
      let uri = pathToFileURL(path.join(tmpdir, "no-such-file.txt")).href;
      await element.activateLink({ altKey: true, button: 0 }, uri);
      assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(launcher.open.mock.callCount(), 0);
    });

    it("ignores a malformed file link", async () => {
      // An encoded separator is the portable case: `fileURLToPath` rejects it
      // on every platform. The other candidates are not portable — a hosted
      // URI (`file://host/…`) is a valid UNC path on Windows, and a pathless
      // one normalizes to the root directory everywhere but Windows, where
      // there is no drive letter to resolve it against.
      await element.activateLink({ altKey: true, button: 0 }, "file:///a%2Fb");
      assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(launcher.open.mock.callCount(), 0);
    });

    it("is wired up as the terminal's OSC 8 link handler", async (testContext) => {
      const terminalView = await createElement(testContext);
      const handler = terminalView.terminal.options.linkHandler;
      assert.equal(handler.allowNonHttpProtocols, true);
      testContext.mock.method(terminalView, "activateLink", () => {});
      let event = { altKey: true, button: 0 };
      handler.activate(event, WEB_URI, {});
      globalThis.assertCalledWith(terminalView.activateLink, event, WEB_URI);
    });
  });

  describe("activateLocalPathLink()", () => {
    let launcher, launcherLease, pane;

    beforeEach((testContext) => {
      ({ launcher, launcherLease } = provideLauncher(testContext));
      pane = lumine.workspace.getCenter().getActivePane();
      testContext.mock.method(lumine.workspace, "open", () => {});
    });

    afterEach(() => launcherLease.dispose());

    it("passes one-based compiler locations to the chooser as zero-based positions", async () => {
      let filePath = path.join(tmpdir, "diagnostic.js");
      await element.activateLocalPathLink({ altKey: true, button: 0 }, filePath, 12, 4);
      assert.deepEqual(globalThis.callArgs(launcher.open), [
        [
          {
            path: filePath,
            pane,
            initialLine: 11,
            initialColumn: 3,
          },
        ],
      ]);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
    });

    it("uses the first column when the compiler supplies only a line", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      await element.activateLocalPathLink({ altKey: true, button: 0 }, filePath, 12);

      assert.deepEqual(globalThis.callArgs(launcher.open), [
        [
          {
            path: filePath,
            pane,
            initialLine: 11,
            initialColumn: 0,
          },
        ],
      ]);
    });

    it("opens files externally with Ctrl and Alt without interpreting their locations", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      await element.activateLocalPathLink(
        { ctrlKey: true, altKey: true, button: 0 },
        filePath,
        12,
        4,
      );

      assert.deepEqual(globalThis.callArgs(lumine.shell.openPath), [[filePath]]);
      assert.equal(launcher.open.mock.callCount(), 0);
      assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("does not fall back to another action when the chooser is unavailable", async (testContext) => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      launcherLease.dispose();
      const dispatch = testContext.mock.method(lumine.commands, "dispatch");

      assert.equal(
        await element.activateLocalPathLink({ altKey: true, button: 0 }, filePath),
        false,
      );
      assert.equal(dispatch.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
    });

    it("keeps a dismissed Launcher request handled without opening the path", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      launcher.open.mock.mockImplementation(async () => {});

      assert.equal(
        await element.activateLocalPathLink({ altKey: true, button: 0 }, filePath),
        true,
      );

      assert.deepEqual(globalThis.callArgs(launcher.open), [[{ path: filePath, pane }]]);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
    });

    it("reveals local paths with Alt and Shift without invoking an opener", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      const event = { altKey: true, shiftKey: true, button: 0 };

      await element.activateLocalPathLink(event, filePath, 12, 4);
      await element.activateLocalPathLink(event, tmpdir);

      assert.deepEqual(globalThis.callArgs(lumine.shell.showItemInFolder), [[filePath], [tmpdir]]);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(launcher.open.mock.callCount(), 0);
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
    });

    it("uses the same Alt guard as web and OSC 8 links", async () => {
      let filePath = path.join(tmpdir, "diagnostic.js");
      for (const event of [
        { button: 0 },
        { ctrlKey: true, button: 0 },
        { metaKey: true, button: 0 },
        { shiftKey: true, button: 0 },
        { ctrlKey: true, shiftKey: true, button: 0 },
        { altKey: true, button: 2 },
      ]) {
        assert.equal(await element.activateLocalPathLink(event, filePath), false);
      }
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
      assert.equal(launcher.open.mock.callCount(), 0);
    });
  });

  describe("links with the open-external service", () => {
    let service, serviceDisposable, launcher, launcherLease, pane;

    beforeEach((testContext) => {
      ({ launcher, launcherLease } = provideLauncher(testContext));
      pane = lumine.workspace.getCenter().getActivePane();
      service = {
        openExternal: testContext.mock.fn(async () => ""),
        showInFolder: testContext.mock.fn(async () => ""),
      };
      serviceDisposable = mainModule.consumeOpenExternal(service);
      testContext.mock.method(lumine.workspace, "open", () => {});
    });

    afterEach(() => {
      serviceDisposable.dispose();
      launcherLease.dispose();
    });

    it("opens detected directories through registered external handlers", async () => {
      assert.equal(
        await element.activateLocalPathLink({ ctrlKey: true, altKey: true, button: 0 }, tmpdir),
        true,
      );
      assert.deepEqual(globalThis.callArgs(service.openExternal), [[tmpdir]]);
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("routes OSC 8 directory links through the same external handlers", async () => {
      const { pathToFileURL } = require("url");

      await element.activateLink(
        { ctrlKey: true, altKey: true, button: 0 },
        pathToFileURL(tmpdir).href,
      );

      assert.deepEqual(globalThis.callArgs(service.openExternal), [[tmpdir]]);
      assert.equal(lumine.shell.openPath.mock.callCount(), 0);
    });

    it("opens detected files through the external handlers with Ctrl and Alt", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");

      await element.activateLocalPathLink(
        { ctrlKey: true, altKey: true, button: 0 },
        filePath,
        12,
        4,
      );

      assert.deepEqual(globalThis.callArgs(service.openExternal), [[filePath]]);
      assert.equal(service.showInFolder.mock.callCount(), 0);
      assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
      assert.equal(launcher.open.mock.callCount(), 0);
    });

    it("uses the system fallback after the service is withdrawn", async () => {
      serviceDisposable.dispose();
      const filePath = path.join(tmpdir, "diagnostic.js");

      const event = { ctrlKey: true, altKey: true, button: 0 };
      await element.activateLocalPathLink(event, tmpdir);
      await element.activateLocalPathLink(event, filePath);

      assert.deepEqual(globalThis.callArgs(lumine.shell.openPath), [[tmpdir], [filePath]]);
      assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
      assert.equal(service.openExternal.mock.callCount(), 0);
      assert.equal(service.showInFolder.mock.callCount(), 0);
    });

    it("reveals files through the current external service with Alt and Shift", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");

      await element.activateLocalPathLink({ altKey: true, shiftKey: true, button: 0 }, filePath);

      assert.deepEqual(globalThis.callArgs(service.showInFolder), [[filePath]]);
      assert.equal(service.openExternal.mock.callCount(), 0);
      assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
      assert.equal(launcher.open.mock.callCount(), 0);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("keeps editor navigation and web links independent of external path handlers", async () => {
      const filePath = path.join(tmpdir, "diagnostic.js");
      const webUri = "https://example.com/";

      await element.activateLocalPathLink({ altKey: true, button: 0 }, filePath, 12, 4);
      await element.activateLink({ altKey: true, button: 0 }, webUri);

      assert.deepEqual(globalThis.callArgs(launcher.open), [
        [
          {
            path: filePath,
            pane,
            initialLine: 11,
            initialColumn: 3,
          },
        ],
      ]);
      assert.deepEqual(globalThis.callArgs(lumine.shell.openExternal), [[webUri]]);
      assert.equal(service.openExternal.mock.callCount(), 0);
      assert.equal(service.showInFolder.mock.callCount(), 0);
    });

    it("requires Ctrl, Alt and the primary button before calling external handlers", async () => {
      for (const event of [
        { button: 0 },
        { ctrlKey: true, button: 0 },
        { ctrlKey: true, altKey: true, button: 2 },
      ]) {
        assert.equal(await element.activateLocalPathLink(event, tmpdir), false);
      }

      assert.equal(await element.activateLocalPathLink({ altKey: true, button: 0 }, tmpdir), true);

      assert.equal(service.openExternal.mock.callCount(), 0);
      assert.equal(service.showInFolder.mock.callCount(), 0);
      assert.deepEqual(globalThis.callArgs(launcher.open), [
        [
          {
            path: tmpdir,
            pane,
          },
        ],
      ]);
    });
  });
});
