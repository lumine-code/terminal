// Run with npm run benchmark:render. Keep capture and latency in separate
// passes: decoding frames competes with the renderer on fast displays.
const fs = require("node:fs/promises");
const path = require("node:path");
const { openLumine, closeLumine, openTerminal, waitForShellToSettle } = require("./helpers");

const echo = String.raw`
process.stdin.setRawMode(true);
// A PTY read can split an update or contain several updates.
let pending = "";
process.stdin.on("data", data => {
  pending += data;
  let end;
  while ((end = pending.indexOf("!")) !== -1) {
    process.stdout.write("\r\x1b[2K" + pending.slice(0, end + 1));
    pending = pending.slice(end + 1);
  }
});
process.stdout.write("ready");
`;

function intervals(times) {
  return times.slice(1).map((next, i) => next - times[i]);
}

function stats(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const at = (p) => Number(sorted[Math.ceil(sorted.length * p) - 1]?.toFixed(2));
  if (!sorted.length) return null;
  return { p50: at(0.5), p95: at(0.95), max: at(1) };
}

async function checkFocus({ app, page }) {
  const native = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getFocusedWindow();
    return { window: Boolean(win?.isVisible()), contents: Boolean(win?.webContents.isFocused()) };
  });
  const focused = await page.evaluate(() => document.hasFocus() && !document.hidden);
  if (!native.window || !native.contents || !focused) {
    throw new Error("Benchmark lost focus " + JSON.stringify({ ...native, focused }));
  }
}

// These functions run inside the isolated editor.
async function measure() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const frame = () => new Promise(requestAnimationFrame);
  const element = document.querySelector("terminal-view");
  const { terminal, pty } = element;
  const clear = "\x1b[2J\x1b[H";
  const send = (data) => pty.emitter.emit("data", data);
  const write = (data) => new Promise((resolve) => terminal.write(data, resolve));
  const base = element.div.main.clientWidth;
  // The host's own resize sequence varies by OS. Supply known redraws
  // through the normal data listener. Input still uses the real PTY.
  pty.resize = () => {};
  function fit(width) {
    const session = lumine.workspace.beginLayoutResize();
    try {
      element.div.terminal.style.width = width + "px";
    } finally {
      session.dispose();
    }
  }
  window.renderProbe = { element, fit, base, wait, frame, write, send, clear };
  const info = {
    viewport: [innerWidth, innerHeight],
    size: [terminal.cols, terminal.rows],
    theme: lumine.themes.getActiveThemeNames(),
    scale: devicePixelRatio,
    canvas: Boolean(terminal.element.querySelector(".xterm-screen canvas")),
    active: lumine.packages.getActivePackages().length,
  };
  if (terminal.cols < 45 || terminal.rows < 10) throw new Error("Terminal viewport too small");
  const samples = [];
  const start = performance.now();
  do {
    samples.push(await frame());
  } while (samples.length < 40 || performance.now() - start < 600);
  const runs = {};
  for (const mode of ["plain", "sync", "echo"]) {
    await wait(300);
    terminal.reset();
    await write("initial");
    const old = terminal.cols;
    fit(Math.floor(base * { plain: 0.87, sync: 0.78, echo: 0.92 }[mode]));
    if (old === terminal.cols) throw new Error("Missing resize before " + mode);
    await frame();
    const starts = new Map(),
      painted = new Map(),
      frames = [];
    let blank = 0,
      partial = 0;
    const sub = terminal.onRender(() => {
      const now = performance.now();
      const b = terminal.buffer.active;
      const line = b.getLine(b.viewportY).translateToString(true);
      if (!line) blank++;
      else if (starts.has(line)) {
        if (!painted.has(line)) painted.set(line, now);
      } else if (line !== "initial") partial++;
    });
    let handle;
    function tick(t) {
      frames.push(t);
      handle = requestAnimationFrame(tick);
    }
    handle = requestAnimationFrame(tick);
    let last;
    try {
      for (let i = 0; i < 32; i++) {
        last = "update-" + i + "!";
        starts.set(last, performance.now());
        if (mode === "echo") terminal.input(last);
        else if (mode === "sync") send("\x1b[?2026h" + clear + last + "\x1b[?2026l");
        else send(clear + last);
        await wait(16);
      }
      const deadline = performance.now() + 2000;
      while (!painted.has(last) && performance.now() < deadline) await frame();
      await frame();
      await frame();
    } finally {
      cancelAnimationFrame(handle);
      sub.dispose();
    }
    runs[mode] = {
      sent: starts.size,
      shown: painted.size,
      last: painted.has(last),
      blank,
      partial,
      delay: [...painted].map(([key, time]) => time - starts.get(key)),
      paints: [...painted.values()],
      frames,
    };
  }
  return { info, samples, runs };
}

async function prepareCapture() {
  const { element, fit, base, write, wait, frame } = window.renderProbe;
  const { terminal } = element;
  await wait(300);
  fit(base);
  await wait(300);
  terminal.reset();
  const marker = (color, rows = 8) =>
    ("\x1b[48;2;" + color + "m" + " ".repeat(28) + "\x1b[0m\r\n").repeat(rows);
  window.renderProbe.marker = marker;
  await write(marker("235;25;25"));
  await frame();
  await frame();
  const rect = terminal.element.querySelector(".xterm-screen").getBoundingClientRect();
  const cell = terminal._core._renderService.dimensions.css.cell;
  // A changing dot outside the probe keeps captures coming during a hold.
  const dot = document.createElement("div");
  dot.style.cssText = "position:fixed;inset:0 auto auto 0;width:8px;height:8px;z-index:2147483647";
  document.body.append(dot);
  function tick() {
    dot.style.background = dot.style.background === "red" ? "blue" : "red";
    window.renderProbe.tick = requestAnimationFrame(tick);
  }
  tick();
  return {
    x: (rect.left + cell.width * 5) / innerWidth,
    top: (rect.top + cell.height * 1.5) / innerHeight,
    bottom: (rect.top + cell.height * 6.5) / innerHeight,
  };
}

async function capture(page) {
  const point = await page.evaluate(prepareCapture);
  const cdp = await page.context().newCDPSession(page);
  const frames = [];
  let ackError;
  cdp.on("Page.screencastFrame", ({ sessionId, data, metadata }) => {
    frames.push({ data, time: metadata.timestamp * 1000 });
    cdp.send("Page.screencastFrameAck", { sessionId }).catch((error) => {
      ackError = error;
    });
  });
  try {
    await cdp.send("Page.startScreencast", { format: "png", maxWidth: 540, everyNthFrame: 1 });
    await page.evaluate(async () => {
      const { fit, base, wait, frame, write, send, clear, marker } = window.renderProbe;
      await wait(650);
      fit(Math.floor(base * 0.89));
      send(clear);
      await write("");
      await frame();
      fit(Math.floor(base * 0.78));
      await frame();
      fit(Math.floor(base * 0.73));
      await wait(65);
      send(marker("25;25;235", 3));
      await wait(20);
      send(marker("25;25;235", 5));
      await wait(320);
      cancelAnimationFrame(window.renderProbe.tick);
    });
    await cdp.send("Page.stopScreencast");
    if (ackError) throw ackError;
  } finally {
    await cdp.detach();
  }
  // Decode after sampling. Only the aggregate counts leave the process.
  const counts = await page.evaluate(
    async ({ data, point }) => {
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d", { willReadFrequently: true });
      const result = { old: 0, next: 0, blank: 0, mixed: 0, stale: 0 };
      for (const encoded of data) {
        const blob = new Blob([Uint8Array.fromBase64(encoded)], { type: "image/png" });
        const bitmap = await createImageBitmap(blob);
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        function read(y) {
          const [red, , blue] = context.getImageData(
            point.x * canvas.width,
            y * canvas.height,
            1,
            1,
          ).data;
          if (red - blue > 100) return "old";
          if (blue - red > 100) return "next";
          return "blank";
        }
        const top = read(point.top),
          bottom = read(point.bottom);
        if (top === "old" && result.next) result.stale++;
        result[top === bottom ? top : "mixed"]++;
      }
      return result;
    },
    { data: frames.map((f) => f.data), point },
  );
  return {
    samples: frames.length,
    intervalMs: stats(intervals(frames.map((f) => f.time))),
    ...counts,
  };
}

// Check the first rendered rows, not just how quickly resize() returns.
// The first narrowing can trim older output; the selected tail must survive.
async function measureHistory() {
  const { element, fit, base, wait, frame, write } = window.renderProbe;
  const { terminal } = element;
  fit(base);
  const wide = terminal.cols;
  terminal.options.scrollback = 100000;
  const results = [];
  const id = (i) => "id-" + String(i).padStart(6, "0");
  for (const [kind, span, tail] of [
    ["wrapped", 1, Math.floor(wide * 0.9)],
    ["short", 1, 9],
    ["threeRows", 3, Math.floor(wide * 0.7)],
    ["twentyRows", 20, Math.floor(wide * 0.2)],
  ]) {
    terminal.reset();
    const length = (span - 1) * wide + tail;
    const lines = Array.from({ length: Math.floor(100000 / span) }, (_, i) => {
      if (span === 1) return id(i).padEnd(length, "x");
      // The selected marker straddles the original wrap boundary.
      return (id(i).padEnd(wide - 4, "x") + "at-" + String(i).padStart(6, "0")).padEnd(length, "y");
    });
    await write(lines.join("\r\n") + "\r\n");
    if (terminal.buffer.active.length !== lines.length * span + 1)
      throw new Error("Unexpected initial history");
    const top = 96000 / span;
    const selected = span === 1 ? id(96003) : "at-" + String(top).padStart(6, "0");
    terminal.scrollToLine(96000);
    terminal.select(span === 1 ? 0 : wide - 4, span === 1 ? 96003 : 96000, 9);
    await wait(500);
    for (let i = 0; i < 6; i++) {
      for (const direction of ["shrink", "grow"]) {
        const before = terminal.cols;
        let first;
        const listener = terminal.onRender(() => {
          if (first) return;
          const buffer = terminal.buffer.active;
          first = {
            time: performance.now(),
            cols: terminal.cols,
            rows: buffer.length,
            top: buffer.getLine(buffer.viewportY)?.translateToString(true).slice(0, 9),
            selection: terminal.getSelection(),
          };
        });
        const start = performance.now();
        try {
          fit(direction === "shrink" ? Math.floor(base / 2) : base);
          await frame();
        } finally {
          listener.dispose();
        }
        if (
          !document.hasFocus() ||
          !first ||
          first.cols === before ||
          first.top !== id(top) ||
          first.selection !== selected ||
          (direction === "grow" && first.cols !== wide)
        ) {
          throw new Error(
            "Incorrect first history frame " + JSON.stringify({ kind, direction, first }),
          );
        }
        results.push({
          kind,
          direction,
          before,
          after: first.cols,
          rows: first.rows,
          paintMs: first.time - start,
          frameMs: performance.now() - start,
        });
        // Include a longer pause so the last grow can run after compaction.
        await wait(i === 5 && direction === "shrink" ? 1500 : 220);
      }
    }
  }
  return results;
}

async function main() {
  const temporaryBase = path.resolve(__dirname, "..", "..", ".dev");
  await fs.mkdir(temporaryBase, { recursive: true });
  const instance = await openLumine({ temporaryBase });
  let report;
  try {
    const { page } = instance;
    await page.evaluate(
      ({ file, echo }) => {
        lumine.config.set("terminal.terminal.shell", file);
        lumine.config.set("terminal.terminal.args", ["-e", echo]);
      },
      { file: process.execPath, echo },
    );
    await openTerminal(page);
    const prompt = await waitForShellToSettle(page);
    if (!prompt.includes("ready")) throw new Error("Missing test PTY");
    await checkFocus(instance);
    const { info, samples, runs } = await page.evaluate(measure);
    const cadenceMs = stats(intervals(samples)).p50;
    report = { info, cadenceMs };
    for (const [mode, { delay, paints, frames, ...counts }] of Object.entries(runs)) {
      const gaps = intervals(frames);
      report[mode] = {
        ...counts,
        delayMs: stats(delay),
        paintGapMs: stats(intervals(paints)),
        frameMs: stats(gaps),
        missed: gaps.reduce((sum, gap) => sum + Math.max(0, Math.round(gap / cadenceMs) - 1), 0),
      };
    }
    await checkFocus(instance);
    report.capture = await capture(page);
    await checkFocus(instance);
    if (process.argv.includes("--history")) {
      const results = await page.evaluate(measureHistory);
      await checkFocus(instance);
      report.history = results.map(({ paintMs, frameMs, ...sample }) => ({
        ...sample,
        paintMs: +paintMs.toFixed(2),
        frameMs: +frameMs.toFixed(2),
      }));
    }
  } finally {
    await closeLumine(instance);
  }
  console.log(JSON.stringify(report, null, 2));
  const { old, next, blank, mixed, stale } = report.capture;
  if (!old || !next || blank || mixed || stale)
    throw new Error("Missing or inconsistent captured redraw");
  for (const name of ["plain", "sync", "echo"]) {
    const sample = report[name];
    if (!sample.last || sample.blank || sample.partial || !sample.frameMs)
      throw new Error("Incomplete " + name + " run");
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
