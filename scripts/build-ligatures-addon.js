const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "..");
const addonManifest = require.resolve("@xterm/addon-ligatures/package.json");
const { version } = require(addonManifest);
const outputPath = path.join(root, "lib/vendor/xterm-ligatures-addon.cjs");

// The published JavaScript contains its own OpenType parser. Build the official
// addon source and resolve font-ligatures from the installed dependency tree.
const { outputFiles } = esbuild.buildSync({
  absWorkingDir: root,
  entryPoints: [path.join(path.dirname(addonManifest), "src/LigaturesAddon.ts")],
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node24",
  external: ["font-ligatures"],
  legalComments: "inline",
  charset: "utf8",
  banner: { js: `// Generated from @xterm/addon-ligatures ${version} by npm run build:ligatures.` },
  write: false,
});

const source = outputFiles[0].text;
if (process.argv.includes("--check")) {
  if (!fs.existsSync(outputPath) || fs.readFileSync(outputPath, "utf8") !== source) {
    console.error("Run npm run build:ligatures to update the generated xterm ligatures addon.");
    process.exitCode = 1;
  }
} else {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, source);
}
