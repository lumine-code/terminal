# terminal

An embedded terminal emulator.

Fork of [pulsar-edit/terminal](https://github.com/pulsar-edit/terminal).

Runs real system shells inside the workspace, rendered with [xterm.js](https://xtermjs.org/) and driven by [node-pty](https://github.com/lumine-code/node-pty), a native module this package installs and builds itself.

## Features

- **Real shells**: spawns system shells such as bash, zsh, fish, PowerShell, and cmd through node-pty.
- **xterm.js rendering**: draws output with xterm.js and an optional WebGL renderer that falls back to DOM rendering.
- **Flexible placement**: opens terminals in the workspace center, any dock, or a split of the active pane.
- **Editor integration**: runs or inserts the editor's selected text in the active terminal.
- **Clickable links**: choose how to open local paths, including compiler-style line and column suffixes, and open web or OSC 8 URLs in their system application.
- **Find**: searches the scrollback with an in-terminal find palette.
- **Theming**: derives its canvas colors from the active UI theme, with package-specific CSS overrides and explicit color settings.
- **Ligatures**: optionally renders coding-font ligatures such as `==` and `>=`.
- **Inline images**: draws images written with SIXEL or iTerm's inline image protocol in place.
- **Image paste**: hands a clipboard image to whichever package saves it and writes its path back.
- **Window-aware agents**: when `lumine-mcp` is active, new and restarted shells receive this window's bridge port while every connection still requires your approval.

![Execute the current script in an integrated terminal.](.github/demo.png)

## Installation

To install `terminal` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/terminal`.

## Commands

Commands available in `lumine-workspace`:

- `terminal:focus`: focus the active terminal, or create one in the default location if none is open,
- `terminal:open`: open a new terminal in the default location,
- `terminal:open-center`: open a new terminal in the workspace center,
- `terminal:open-bottom-dock`: open a new terminal in the bottom dock,
- `terminal:open-left-dock`: open a new terminal in the left dock,
- `terminal:open-right-dock`: open a new terminal in the right dock,
- `terminal:open-split-up`: open a new terminal by splitting the active pane upward,
- `terminal:open-split-down`: open a new terminal by splitting the active pane downward,
- `terminal:open-split-left`: open a new terminal by splitting the active pane leftward,
- `terminal:open-split-right`: open a new terminal by splitting the active pane rightward,
- `terminal:focus-next`: focus the next terminal,
- `terminal:focus-previous`: focus the previous terminal,
- `terminal:run-selected-text`: run the editor's selected text in the active terminal,
- `terminal:insert-selected-text`: insert the editor's selected text into the active terminal,
- `terminal:close-all`: close every open terminal.

Commands available in `terminal-view`:

- `terminal:close`: close this terminal,
- `terminal:find`: open the find palette,
- `terminal:find-next`: jump to the next find match,
- `terminal:find-previous`: jump to the previous find match,
- `terminal:set-selection-as-find-pattern`: use the selected terminal text as the find pattern,
- `terminal:clear`: clear the terminal screen,
- `terminal:send-sigint`: send an interrupt (SIGINT) to the running process,
- `terminal:previous-command`: scroll to the previous command's prompt,
- `terminal:next-command`: scroll to the next command's prompt,
- `terminal:paste-image`: save the clipboard image and write its path into the terminal,
- `terminal:restart`: restart the terminal's process,
- `terminal:unfocus`: return focus to what was active before the terminal.

## Usage

See the [Terminal guide](docs/usage.md) for placement, editor text, links, scrollback search, images, shell integration and appearance.

Document inspectors can read the terminal's title and live working directory through the pane-item metadata API. Inspecting a terminal does not start a process or treat its working directory as a backing file.

Run/Insert Selected Text accepts up to 1 Mi UTF-16 code units per invocation by default. `maximumEditorInputLength` can raise that protocol-input budget to 16 Mi. The complete selection or current line is checked before reading or opening a terminal; oversized input is reported and nothing is sent or truncated.

## Customization

The terminal treats CSS custom properties on `:root` as the source of truth for its colors. Redefine any of them in your `styles.css` to override the defaults:

```css
:root {
  --terminal-color-red: #ff5555;
  --terminal-color-green: #50fa7b;
  --terminal-cursor-color: #f8f8f2;
}
```

## Services

- `launcher.provider`: provided to create new terminal items through Launcher.
- `background-tips.provider`: provided to explain terminal actions in an empty workspace.
- [`terminal`](docs/terminal.md): provided to let other packages open terminals and run commands in them.
- `launcher`: consumed to choose how and where local terminal links open.
- `open-external`: consumed to open or reveal local paths through registered external handlers.
- `mcp.bridge`: consumed to pass this window's bridge address to terminal processes.
- `tree-view.selection`: consumed to find the working directory for a clicked tree entry or the current tree selection.

## Rendering benchmark

Run `npm run benchmark:render` with a built sibling Lumine checkout and a visible desktop. Keep the editor window focused. The benchmark opens a temporary profile, uses a local Node echo process and removes the profile when it closes. It needs no external services.

The first pass reports 32 updates each for plain output, synchronized output and input echoed by a real PTY. The two output streams enter through the PTY data listener. The benchmark intercepts shell resize requests to keep operating system redraws out of those samples. Compare `shown` with `sent` before reading the latency percentiles. `delayMs` ends at xterm's render event for a visible update. `paintGapMs` measures the gaps between those updates. `frameMs` and `missed` describe animation callbacks separately.

A second pass captures Chromium frames during a split erase and redraw. Two color probes must switch together and stay on the new image. A missing marker, blank, mixed or stale capture fails the run. Compare the capture interval with `cadenceMs` since Chromium may sample fewer frames than the display presents. Timing has no CI threshold.

Use `npm run benchmark:history` to append a resize test with about 100,000 screen rows. It checks the first painted line and the selected text across six narrowing and widening cycles. Alongside short lines and lines that wrap only when narrowed, it exercises lines that already span three or twenty rows, with a selection across the original wrap boundary. Each sample records time through the first correct xterm render (`paintMs`) and through the next animation callback (`frameMs`). The last widening follows a 1.5 second pause to allow idle memory compaction.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
