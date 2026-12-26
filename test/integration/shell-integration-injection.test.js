const { describe, beforeEach, after, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("path");
const { getShellIntegrationInjection } = require("../../lib/shell-integration");
const utils = require("../../lib/utils");

const SCRIPT_ROOT = path.resolve(__dirname, "../..", "shell-integration");
const createdZdotdirs = new Set();

describe("getShellIntegrationInjection", () => {
  beforeEach(() => {
    lumine.config.set("terminal.shellIntegration.enabled", true);
  });

  after(async () => {
    for (const directory of createdZdotdirs)
      await fs.rm(directory, { recursive: true, force: true });
  });

  it("declines when disabled or when the shell is unsupported", async () => {
    lumine.config.set("terminal.shellIntegration.enabled", false);
    assert.deepEqual(await getShellIntegrationInjection("/bin/bash", [], {}), {
      enabled: false,
      reason: "Disabled in settings",
    });
    lumine.config.set("terminal.shellIntegration.enabled", true);
    assert.deepEqual(await getShellIntegrationInjection("/bin/sh", [], {}), {
      enabled: false,
      reason: "Unsupported shell: sh",
    });
  });

  it("declines on Windows builds too old for reliable integration", async (t) => {
    t.mock.method(utils, "isWindows", () => true);
    t.mock.method(utils, "windowsBuildNumber", () => 17000);
    assert.deepEqual(await getShellIntegrationInjection("bash.exe", [], {}), {
      enabled: false,
      reason: "Windows build too old",
    });
  });

  it("injects bash and preserves login intent", async () => {
    const plain = await getShellIntegrationInjection("/usr/bin/bash", [], {});
    assert.equal(plain.enabled, true);
    assert.deepEqual(plain.injection.args, [
      "--init-file",
      path.join(SCRIPT_ROOT, "shell-integration-bash.sh"),
    ]);
    assert.equal(plain.injection.env.LUMINE_TERMINAL_INJECTION, "1");
    assert.match(plain.injection.env.LUMINE_TERMINAL_NONCE, /^[0-9a-f-]{36}$/i);

    const login = await getShellIntegrationInjection("bash", ["-l"], {});
    assert.equal(login.injection.env.LUMINE_TERMINAL_SHELL_LOGIN, "1");
    assert.ok(!login.injection.args.includes("-l"));
  });

  it("injects fish and rejects custom shell arguments", async () => {
    const result = await getShellIntegrationInjection("fish", ["-l"], {});
    assert.deepEqual(result.injection.args, [
      "-l",
      "--init-command",
      `source "${path.join(SCRIPT_ROOT, "shell-integration.fish")}"`,
    ]);
    assert.deepEqual(await getShellIntegrationInjection("fish", ["-c", "echo hi"], {}), {
      enabled: false,
      reason: "Unsupported arguments",
    });
  });

  it("injects PowerShell without replacing unsupported arguments", async () => {
    const result = await getShellIntegrationInjection("pwsh", [], {});
    assert.equal(result.enabled, true);
    assert.ok(result.injection.args.includes("-noexit"));
    assert.ok(result.injection.args.join(" ").includes("shell-integration.ps1"));
    assert.deepEqual(await getShellIntegrationInjection("pwsh", ["-File", "profile.ps1"], {}), {
      enabled: false,
      reason: "Unsupported arguments",
    });
  });

  it("prepares one private, content-addressed ZDOTDIR and preserves the user's one", async () => {
    const [first, second] = await Promise.all([
      getShellIntegrationInjection("zsh", [], { ZDOTDIR: "/user/dotfiles" }),
      getShellIntegrationInjection("zsh", [], { ZDOTDIR: "/other" }),
    ]);
    assert.equal(first.enabled, true);
    assert.equal(first.injection.env.ZDOTDIR, second.injection.env.ZDOTDIR);
    assert.match(
      path.basename(first.injection.env.ZDOTDIR),
      new RegExp(new RegExp(`-lumine-zsh-[0-9a-f]{12}-${process.pid}$`)),
    );
    assert.equal(first.injection.env.USER_ZDOTDIR, "/user/dotfiles");
    assert.equal(second.injection.env.USER_ZDOTDIR, "/other");
    createdZdotdirs.add(first.injection.env.ZDOTDIR);
    for (const [sourceName, destinationName] of [
      ["shell-integration-rc.zsh", ".zshrc"],
      ["shell-integration-profile.zsh", ".zprofile"],
      ["shell-integration-env.zsh", ".zshenv"],
      ["shell-integration-login.zsh", ".zlogin"],
    ]) {
      const source = path.join(SCRIPT_ROOT, sourceName);
      const destination = path.join(first.injection.env.ZDOTDIR, destinationName);
      assert.equal(await fs.readFile(destination, "utf8"), await fs.readFile(source, "utf8"));
      if (process.platform !== "win32") {
        assert.equal(
          (await fs.stat(destination)).mode & 0o777,
          (await fs.stat(source)).mode & 0o777,
        );
      }
    }
    if (process.platform !== "win32") {
      assert.equal((await fs.stat(first.injection.env.ZDOTDIR)).mode & 0o777, 0o700);
    }
  });
});
