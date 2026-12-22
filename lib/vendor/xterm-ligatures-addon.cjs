// Generated from @xterm/addon-ligatures 0.10.0 by npm run build:ligatures.
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// node_modules/@xterm/addon-ligatures/src/LigaturesAddon.ts
var LigaturesAddon_exports = {};
__export(LigaturesAddon_exports, {
  LigaturesAddon: () => LigaturesAddon
});
module.exports = __toCommonJS(LigaturesAddon_exports);

// node_modules/@xterm/addon-ligatures/src/font.ts
var import_font_ligatures = require("font-ligatures");

// node_modules/@xterm/addon-ligatures/src/parse.ts
/**
 * Copyright (c) 2018 The xterm.js authors. All rights reserved.
 * @license MIT
 */
function parse(family) {
  if (typeof family !== "string") {
    throw new Error("Font family must be a string");
  }
  const context = {
    input: family,
    offset: 0
  };
  const families = [];
  let currentFamily = "";
  while (context.offset < context.input.length) {
    const char = context.input[context.offset++];
    switch (char) {
      // String
      case "'":
      case '"':
        currentFamily += parseString(context, char);
        break;
      // End of family
      case ",":
        families.push(currentFamily);
        currentFamily = "";
        break;
      default:
        if (!/\s/.test(char)) {
          context.offset--;
          currentFamily += parseIdentifier(context);
          families.push(currentFamily);
          currentFamily = "";
        }
    }
  }
  return families;
}
function parseString(context, quoteChar) {
  let str = "";
  let escaped = false;
  while (context.offset < context.input.length) {
    const char = context.input[context.offset++];
    if (escaped) {
      if (/[\dA-Fa-f]/.test(char)) {
        context.offset--;
        str += parseUnicode(context);
      } else if (char !== "\n") {
        str += char;
      }
      escaped = false;
    } else {
      switch (char) {
        // Terminated quote
        case quoteChar:
          return str;
        // Begin escape
        case "\\":
          escaped = true;
          break;
        // Add character to string
        default:
          str += char;
      }
    }
  }
  throw new Error("Unterminated string");
}
function parseIdentifier(context) {
  let str = "";
  let escaped = false;
  while (context.offset < context.input.length) {
    const char = context.input[context.offset++];
    if (escaped) {
      if (/[\dA-Fa-f]/.test(char)) {
        context.offset--;
        str += parseUnicode(context);
      } else {
        str += char;
      }
      escaped = false;
    } else {
      switch (char) {
        // Begin escape
        case "\\":
          escaped = true;
          break;
        // Terminate identifier
        case ",":
          return str;
        default:
          if (/\s/.test(char)) {
            if (!str.endsWith(" ")) {
              str += " ";
            }
          } else {
            str += char;
          }
      }
    }
  }
  return str;
}
function parseUnicode(context) {
  let str = "";
  while (context.offset < context.input.length) {
    const char = context.input[context.offset++];
    if (/\s/.test(char)) {
      return unicodeToString(str);
    }
    if (str.length >= 6 || !/[\dA-Fa-f]/.test(char)) {
      context.offset--;
      return unicodeToString(str);
    }
    str += char;
  }
  return unicodeToString(str);
}
function unicodeToString(codePoint) {
  return String.fromCodePoint(parseInt(codePoint, 16));
}

// node_modules/@xterm/addon-ligatures/src/font.ts
/**
 * Copyright (c) 2018 The xterm.js authors. All rights reserved.
 * @license MIT
 */
var fontsPromise = void 0;
async function load(fontFamily, cacheSize) {
  if (!fontsPromise) {
    if (typeof navigator !== "undefined" && "fonts" in navigator) {
      try {
        const status = await navigator.permissions.request?.({
          name: "local-fonts"
        });
        if (status && status.state !== "granted") {
          throw new Error("Permission to access local fonts not granted.");
        }
      } catch (err) {
        if (err.name !== "TypeError") {
          throw err;
        }
      }
      const fonts2 = {};
      try {
        const fontsIterator = await navigator.fonts.query();
        for (const metadata of fontsIterator) {
          if (!fonts2.hasOwnProperty(metadata.family)) {
            fonts2[metadata.family] = [];
          }
          fonts2[metadata.family].push(metadata);
        }
        fontsPromise = Promise.resolve(fonts2);
      } catch (err) {
        console.error(err.name, err.message);
      }
    } else if (typeof window !== "undefined" && "queryLocalFonts" in window) {
      const fonts2 = {};
      try {
        const fontsIterator = await window.queryLocalFonts();
        for (const metadata of fontsIterator) {
          if (!fonts2.hasOwnProperty(metadata.family)) {
            fonts2[metadata.family] = [];
          }
          fonts2[metadata.family].push(metadata);
        }
        fontsPromise = Promise.resolve(fonts2);
      } catch (err) {
        console.error(err.name, err.message);
      }
    }
    if (!fontsPromise) {
      fontsPromise = Promise.resolve({});
    }
  }
  const fonts = await fontsPromise;
  for (const family of parse(fontFamily)) {
    if (genericFontFamilies.includes(family)) {
      return void 0;
    }
    if (fonts.hasOwnProperty(family) && fonts[family].length > 0) {
      const font = fonts[family][0];
      if ("blob" in font) {
        const bytes = await font.blob();
        const buffer = await bytes.arrayBuffer();
        return (0, import_font_ligatures.loadBuffer)(buffer, { cacheSize });
      }
      return void 0;
    }
  }
  return void 0;
}
var genericFontFamilies = [
  "serif",
  "sans-serif",
  "cursive",
  "fantasy",
  "monospace",
  "system-ui",
  "emoji",
  "math",
  "fangsong"
];

// node_modules/@xterm/addon-ligatures/src/index.ts
/**
 * Copyright (c) 2018 The xterm.js authors. All rights reserved.
 * @license MIT
 */
var CACHE_SIZE = 1e5;
function enableLigatures(term, fallbackLigatures = []) {
  let currentFontName = void 0;
  let font = void 0;
  let loadingState = 0 /* UNLOADED */;
  let loadError = void 0;
  return term.registerCharacterJoiner((text) => {
    const termFont = term.options.fontFamily;
    if (termFont && (loadingState === 0 /* UNLOADED */ || currentFontName !== termFont)) {
      font = void 0;
      loadingState = 1 /* LOADING */;
      currentFontName = termFont;
      const currentCallFontName = currentFontName;
      load(currentCallFontName, CACHE_SIZE).then((f) => {
        if (currentCallFontName === term.options.fontFamily) {
          loadingState = 2 /* LOADED */;
          font = f;
          if (f) {
            term.refresh(0, term.rows - 1);
          }
        }
      }).catch((e) => {
        if (currentCallFontName === term.options.fontFamily) {
          loadingState = 3 /* FAILED */;
          if (term.options.logLevel === "debug") {
            console.debug(loadError, new Error("Failure while loading font"));
          }
          font = void 0;
          loadError = e;
        }
      });
    }
    if (font && loadingState === 2 /* LOADED */) {
      return font.findLigatureRanges(text).map(
        (range) => [range[0], range[1]]
      );
    }
    return getFallbackRanges(text, fallbackLigatures);
  });
}
function getFallbackRanges(text, fallbackLigatures) {
  const ranges = [];
  for (let i = 0; i < text.length; i++) {
    for (let j = 0; j < fallbackLigatures.length; j++) {
      if (text.startsWith(fallbackLigatures[j], i)) {
        ranges.push([i, i + fallbackLigatures[j].length]);
        i += fallbackLigatures[j].length - 1;
        break;
      }
    }
  }
  return ranges;
}

// node_modules/@xterm/addon-ligatures/src/LigaturesAddon.ts
/**
 * Copyright (c) 2018 The xterm.js authors. All rights reserved.
 * @license MIT
 */
var LigaturesAddon = class {
  _fallbackLigatures;
  _fontFeatureSettings;
  _terminal;
  _characterJoinerId;
  constructor(options) {
    this._fallbackLigatures = (options?.fallbackLigatures || [
      "<--",
      "<---",
      "<<-",
      "<-",
      "->",
      "->>",
      "-->",
      "--->",
      "<==",
      "<===",
      "<<=",
      "<=",
      "=>",
      "=>>",
      "==>",
      "===>",
      ">=",
      ">>=",
      "<->",
      "<-->",
      "<--->",
      "<---->",
      "<=>",
      "<==>",
      "<===>",
      "<====>",
      "::",
      ":::",
      "<~~",
      "</",
      "</>",
      "/>",
      "~~>",
      "==",
      "!=",
      "/=",
      "~=",
      "<>",
      "===",
      "!==",
      "!===",
      "<:",
      ":=",
      "*=",
      "*+",
      "<*",
      "<*>",
      "*>",
      "<|",
      "<|>",
      "|>",
      "+*",
      "=*",
      "=:",
      ":>",
      "/*",
      "*/",
      "+++",
      "<!--",
      "<!---"
    ]).sort((a, b) => b.length - a.length);
    this._fontFeatureSettings = options?.fontFeatureSettings;
  }
  activate(terminal) {
    if (!terminal.element) {
      throw new Error("Cannot activate LigaturesAddon before open is called");
    }
    this._terminal = terminal;
    this._characterJoinerId = enableLigatures(terminal, this._fallbackLigatures);
    terminal.element.style.fontFeatureSettings = this._fontFeatureSettings ?? '"calt" on';
  }
  dispose() {
    if (this._characterJoinerId !== void 0) {
      this._terminal?.deregisterCharacterJoiner(this._characterJoinerId);
      this._characterJoinerId = void 0;
    }
    if (this._terminal?.element) {
      this._terminal.element.style.fontFeatureSettings = "";
    }
  }
};
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  LigaturesAddon
});
