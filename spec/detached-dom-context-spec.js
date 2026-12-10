describe("terminal commands across DOM realms", () => {
  let main, extra;
  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("terminal")).mainModule;
    extra = await lumine.workspace.openEditorWindow({ show: false });
  });
  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
    await lumine.packages.deactivatePackage("terminal");
  });
  it("resolves native auxiliary elements as command targets", () => {
    const terminal = extra.getDocument().createElement("terminal-view");
    const target = extra.getDocument().createElement("button");
    terminal.appendChild(target);
    expect(main.inferTerminalElement({ target })).toBe(terminal);
    const input = extra.getDocument().createElement("input");
    expect(main.describeFocus(input)).toEqual({ type: "element", element: input });
  });
  it("uses the clicked item from the auxiliary window for the terminal directory", async () => {
    const workspace = lumine.workspace;
    const pane = extra.getEditorContainer().getActivePane();
    const item = await workspace.open(__filename, { pane, opener: "text-editor" });
    const activeItem = await workspace.open(undefined, { pane });
    const control = extra.getDocument().createElement("div");
    const target = control.appendChild(extra.getDocument().createElement("span"));
    pane.getElement().appendChild(control);
    const registration = workspace.addPaneItemTarget(control, item);
    const open = spyOn(main, "openNewTerminal");
    try {
      await lumine.commands.dispatch(target, "terminal:open");

      expect(pane.getActiveItem()).toBe(activeItem);
      expect(open).toHaveBeenCalledTimes(1);
      expect(open.calls.argsFor(0)[0]?.cwd).toBe(item.getPath());
    } finally {
      registration.dispose();
      control.remove();
    }
  });
  it("passes the pane in the terminal's auxiliary window to Launcher", async () => {
    const pane = extra.getEditorContainer().getActivePane();
    const { TerminalElement } = require("../lib/element");
    const terminal = TerminalElement.create();
    const open = jasmine.createSpy("Launcher open").and.resolveTo();
    const provider = lumine.packages.serviceHub.provide("launcher", "1.0.0", {
      open,
      create: async () => {},
    });
    try {
      pane.getElement().appendChild(terminal);
      const path = "diagnostic.js";

      await terminal.activateLocalPathLink({ altKey: true, button: 0 }, path);

      expect(open).toHaveBeenCalledOnceWith({ path, pane });
    } finally {
      terminal.remove();
      provider.dispose();
    }
  });
  it("restores the command window's focus after another window updates global history", () => {
    const local = extra.getDocument().createElement("input");
    const other = document.createElement("input");
    extra.getElement().appendChild(local);
    lumine.workspace.getElement().appendChild(other);
    local.focus();
    local.dispatchEvent(new (extra.getDOMWindow().FocusEvent)("focusin", { bubbles: true }));
    expect(extra.getDocument().activeElement).toBe(local);
    expect(main.previousFocusByDocument.get(extra.getDocument())).toEqual({
      type: "element",
      element: local,
    });
    other.focus();
    const restore = spyOn(local, "focus").and.callThrough();
    const steal = spyOn(other, "focus").and.callThrough();
    expect(main.unfocus({ target: extra.getElement() })).toBeTrue();
    expect(restore).toHaveBeenCalled();
    expect(steal).not.toHaveBeenCalled();
    other.remove();
  });
});
