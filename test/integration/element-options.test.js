const { describe, beforeEach, afterEach, it } = require("node:test");
const { configSchema } = require("../../package.json");
const { activatePackage } = require("../helpers");
const { bareElement } = require("../element-fixture");
const assert = require("node:assert/strict");

describe("TerminalElement configuration", () => {
  let element;
  beforeEach(async (t) => {
    await activatePackage();
    element = bareElement(t);
    globalThis.attachToDOM(element);
  });

  describe("getShellCommand()", () => {
    let originalShell, originalComspec, originalLoginShell;
    const platform = Object.getOwnPropertyDescriptor(process, "platform");

    beforeEach(() => {
      originalShell = lumine.config.get("terminal.terminal.shell");
      originalComspec = process.env.COMSPEC;
      originalLoginShell = process.env.SHELL;
      lumine.config.set("terminal.terminal.shell", "");
    });

    afterEach(() => {
      Object.defineProperty(process, "platform", platform);
      lumine.config.set("terminal.terminal.shell", originalShell);
      if (originalComspec === undefined) delete process.env.COMSPEC;
      else process.env.COMSPEC = originalComspec;
      if (originalLoginShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = originalLoginShell;
    });

    for (const [label, platform, variable, value, expected] of [
      [
        "uses COMSPEC for a blank Windows setting without saving it",
        "win32",
        "COMSPEC",
        "C:\\Windows\\System32\\cmd.exe",
      ],
      ["uses cmd.exe when COMSPEC is absent", "win32", "COMSPEC", undefined, "cmd.exe"],
      [
        "uses the login shell for a blank Unix setting without saving it",
        "linux",
        "SHELL",
        "/bin/zsh",
      ],
      ["uses /bin/sh when SHELL is absent", "linux", "SHELL", undefined, "/bin/sh"],
    ]) {
      it(label, () => {
        Object.defineProperty(process, "platform", { value: platform });
        if (value === undefined) delete process.env[variable];
        else process.env[variable] = value;
        assert.equal(element.getShellCommand(), expected ?? value);
        assert.equal(lumine.config.get("terminal.terminal.shell"), "");
      });
    }

    it("uses an explicitly configured shell instead of the environment default", () => {
      lumine.config.set("terminal.terminal.shell", "custom-shell");

      assert.equal(element.getShellCommand(), "custom-shell");
    });
  });

  describe("getExtraXTermOptions()", () => {
    it("passes along values defined in the package config", () => {
      lumine.config.set("terminal.xterm.additionalOptions", `{ "foo": false }`);
      assert.deepEqual(element.getExtraXTermOptions(), { foo: false });
    });

    it("notifies the user when the config field is invalid JSON", (testContext) => {
      testContext.mock.method(lumine.notifications, "addError");
      lumine.config.set("terminal.xterm.additionalOptions", `{ "foo": false`);
      assert.deepEqual(element.getExtraXTermOptions(), {});
      assert.ok(lumine.notifications.addError.mock.callCount() > 0);
    });
  });

  describe("getOverviewRulerOptions()", () => {
    it("sizes the overlay from the editor token without creating a native probe", (testContext) => {
      element.style.setProperty("--scrollbar-size-editor", "14px");
      testContext.mock.method(element, "appendChild");
      assert.equal(element.getOverviewRulerOptions().width, 14);
      assert.equal(element.appendChild.mock.callCount(), 0);
    });

    it("uses the same supported thickness bounds as the shared scrollbar", () => {
      element.style.setProperty("--scrollbar-size-editor", "80px");
      assert.equal(element.getOverviewRulerOptions().width, 40);
      element.style.setProperty("--scrollbar-size-editor", "1px");
      assert.equal(element.getOverviewRulerOptions().width, 4);
    });
  });

  describe("getEnv()", () => {
    it("advertises truecolor support", () => {
      assert.equal(element.getEnv().COLORTERM, "truecolor");
    });

    it("identifies Lumine and its version", () => {
      let env = element.getEnv();
      assert.equal(env.TERM_PROGRAM, "lumine");
      assert.equal(env.TERM_PROGRAM_VERSION, lumine.application.getVersion());
    });

    it("removes inherited terminal, multiplexer, GUI launcher, and Electron metadata", () => {
      let inherited = {
        ALACRITTY_LOG: "1",
        ELECTRON_RUN_AS_NODE: "1",
        GHOSTTY_RESOURCES_DIR: "ghostty",
        ITERM_SESSION_ID: "iterm",
        KITTY_WINDOW_ID: "kitty",
        KONSOLE_VERSION: "konsole",
        TERM_SESSION_ID: "term",
        VSCODE_INJECTION: "vscode",
        VTE_VERSION: "vte",
        WEZTERM_PANE: "wezterm",
        WT_SESSION: "wt",
        TMUX: "tmux",
        TMUX_PANE: "pane",
        STY: "screen",
        SSH_TTY: "/dev/pts/1",
        DESKTOP_STARTUP_ID: "desktop",
        GIO_LAUNCHED_DESKTOP_FILE: "lumine.desktop",
        XDG_ACTIVATION_TOKEN: "token",
      };
      let original = Object.fromEntries(
        Object.keys(inherited).map((key) => [key, process.env[key]]),
      );
      try {
        Object.assign(process.env, inherited);
        let env = element.getEnv();
        for (let key of Object.keys(inherited)) assert.equal(env[key], undefined);
      } finally {
        for (let [key, value] of Object.entries(original)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    it("removes AppImage launcher state even when APPIMAGE is empty", () => {
      let keys = ["APPIMAGE", "LD_LIBRARY_PATH", "ARGV0", "OWD", "APPDIR"];
      let original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
      try {
        process.env.APPIMAGE = "";
        process.env.LD_LIBRARY_PATH = "app-libraries";
        process.env.ARGV0 = "lumine";
        process.env.OWD = "/old-working-directory";
        process.env.APPDIR = "/mounted-appimage";

        let env = element.getEnv();
        for (let key of keys) assert.equal(env[key], undefined);
      } finally {
        for (let [key, value] of Object.entries(original)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    it("applies fallback, inherited, sanitized, Lumine, override, and delete layers in order", () => {
      let originalSafe = process.env.TERMINAL_TEST_SAFE;
      try {
        process.env.TERMINAL_TEST_SAFE = "inherited";
        lumine.config.set(
          "terminal.terminal.env.fallbackEnv",
          JSON.stringify({ TERMINAL_TEST_SAFE: "fallback", TERM_PROGRAM: "foreign" }),
        );
        lumine.config.set(
          "terminal.terminal.env.overrideEnv",
          JSON.stringify({ TERMINAL_TEST_SAFE: "override", TERM_PROGRAM: "custom" }),
        );
        lumine.config.set("terminal.terminal.env.deleteEnv", ["COLORTERM"]);

        let env = element.getEnv(3100);
        assert.equal(env.TERMINAL_TEST_SAFE, "override");
        assert.equal(env.TERM_PROGRAM, "custom");
        assert.equal(env.TERM_PROGRAM_VERSION, lumine.application.getVersion());
        assert.equal(env.LUMINE_BRIDGE_PORT, "3100");
        assert.equal(env.COLORTERM, undefined);
      } finally {
        if (originalSafe === undefined) delete process.env.TERMINAL_TEST_SAFE;
        else process.env.TERMINAL_TEST_SAFE = originalSafe;
      }
    });

    it("deletes process launch variables by default", () => {
      assert.deepEqual(configSchema.terminal.properties.env.properties.deleteEnv.default, [
        "NODE_ENV",
        "NODE_OPTIONS",
        "WINDOW",
      ]);
    });

    it("lets the delete list remove COLORTERM", () => {
      lumine.config.set("terminal.terminal.env.deleteEnv", ["COLORTERM"]);
      assert.equal(element.getEnv().COLORTERM, undefined);
    });

    it("removes inherited MCP connection details without changing process.env", () => {
      let original = {
        LUMINE_BRIDGE_HOST: process.env.LUMINE_BRIDGE_HOST,
        LUMINE_BRIDGE_PORT: process.env.LUMINE_BRIDGE_PORT,
        LUMINE_BRIDGE_TOKEN: process.env.LUMINE_BRIDGE_TOKEN,
      };
      try {
        process.env.LUMINE_BRIDGE_HOST = "127.0.0.1";
        process.env.LUMINE_BRIDGE_PORT = "3000";
        process.env.LUMINE_BRIDGE_TOKEN = "secret";

        let env = element.getEnv();

        assert.equal(env.LUMINE_BRIDGE_HOST, undefined);
        assert.equal(env.LUMINE_BRIDGE_PORT, undefined);
        assert.equal(env.LUMINE_BRIDGE_TOKEN, undefined);
        assert.equal(process.env.LUMINE_BRIDGE_HOST, "127.0.0.1");
        assert.equal(process.env.LUMINE_BRIDGE_PORT, "3000");
        assert.equal(process.env.LUMINE_BRIDGE_TOKEN, "secret");
      } finally {
        for (let [key, value] of Object.entries(original)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    it("applies the user's override and delete settings after the MCP port", () => {
      lumine.config.set(
        "terminal.terminal.env.overrideEnv",
        JSON.stringify({ LUMINE_BRIDGE_PORT: "4321" }),
      );
      assert.equal(element.getEnv(3000).LUMINE_BRIDGE_PORT, "4321");

      lumine.config.set("terminal.terminal.env.deleteEnv", ["LUMINE_BRIDGE_PORT"]);
      assert.equal(element.getEnv(3000).LUMINE_BRIDGE_PORT, undefined);
    });
  });

  describe("getXtermOptions()", () => {
    it("uses a steady cursor", () => {
      assert.equal(element.getXtermOptions().cursorBlink, false);
    });

    it("keeps text readable against application-defined cell backgrounds", () => {
      assert.equal(element.getXtermOptions().minimumContrastRatio, 4.5);
    });

    it("applies the configured scrollback", () => {
      lumine.config.set("terminal.xterm.scrollback", 4321);
      assert.equal(element.getXtermOptions().scrollback, 4321);
    });

    it("lets additionalOptions override scrollback", () => {
      lumine.config.set("terminal.xterm.additionalOptions", `{ "scrollback": 99 }`);
      assert.equal(element.getXtermOptions().scrollback, 99);
    });

    it("lets additionalOptions override the minimum contrast ratio", () => {
      lumine.config.set("terminal.xterm.additionalOptions", `{ "minimumContrastRatio": 1 }`);
      assert.equal(element.getXtermOptions().minimumContrastRatio, 1);
    });
  });
});
