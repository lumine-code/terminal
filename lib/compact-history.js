// xterm 6.0.0 stores [content, foreground, background] per cell. Only
// compact unwrapped history with one ordinary UTF-16 unit per occupied
// cell and default, empty cells after that. Never flatten a styled blank.
const WORDS = 3;
const compactText = Symbol("compact history text");

function restore(data) {
  delete this[compactText];
  delete this.resize;
  delete this.cleanupMemory;
  delete this.translateToString;
  Object.defineProperty(this, "_data", {
    value: data,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

// Keep BufferLine identity for selection anchors and command markers.
// Accessing individual cells (also on recycle) restores native storage
// before xterm gets a chance to read or mutate it.
const cells = {
  get() {
    const data = new this.constructor(this.length)._data;
    const text = this[compactText];
    for (let i = 0; i < text.length; i++) data[i * WORDS] |= text.charCodeAt(i);
    restore.call(this, data);
    return data;
  },
  set: restore,
  enumerable: true,
  configurable: true,
};

function translate(trim, start, end, columns) {
  const text = this[compactText];
  if (trim && !columns && !(start < 0 || end < 0))
    return text.slice(start ?? 0, end ?? text.length);
  return Object.getPrototypeOf(this).translateToString.call(this, trim, start, end, columns);
}

function resize(cols, fill) {
  if (cols <= this.length && cols >= this[compactText].length) {
    this.length = cols;
    return false;
  }
  // An unadapted resize may request a different fill. Restore the whole
  // row before the native code truncates it or adds the new cells.
  cells.get.call(this);
  return this.resize(cols, fill);
}

function alreadyCompact() {
  return 0;
}

function storeText(row, empty, codes) {
  const length = row.getTrimmedLength();
  if (
    length > row.length / 2 ||
    length > 512 ||
    Object.keys(row._combined).length ||
    Object.keys(row._extendedAttrs).length
  )
    return false;
  const data = row._data;
  for (let i = 0; i < data.length; i += WORDS) {
    if (data[i + 1] || data[i + 2]) return false;
    const code = data[i] - empty;
    if (i < length * WORDS) {
      if (code < 1 || code > 65535) return false;
      codes[i / WORDS] = code;
    } else if (code !== 0) return false;
  }
  codes.length = length;
  row[compactText] = String.fromCharCode(...codes);
  row.resize = resize;
  row.cleanupMemory = alreadyCompact;
  row.translateToString = translate;
  Object.defineProperty(row, "_data", cells);
  return true;
}

module.exports = { WORDS, compactText, storeText };
