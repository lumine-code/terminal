// Resolve custom properties through CSS before handing them to xterm. Build
// every probe off-DOM, then read the whole palette with no intervening writes.
module.exports = function readThemeColors(properties, root = document.documentElement) {
  const doc = root.ownerDocument;
  const view = doc.defaultView;
  const style = view.getComputedStyle(root);
  const fragment = doc.createDocumentFragment();
  const probes = [];
  const colors = {};
  for (const [key, spec] of Object.entries(properties)) {
    const [name, fallback] = Array.isArray(spec) ? spec : [spec];
    const declared = style.getPropertyValue(name).trim();
    const value = declared && view.CSS.supports("color", declared) ? declared : fallback;
    colors[key] = undefined;
    if (!value) continue;
    const probe = doc.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none;";
    probe.style.color = value;
    // Absolute sRGB values already serialize in xterm's input format.
    const normalized = probe.style.color;
    if (/^rgba?\([\d.]+,/.test(normalized)) {
      colors[key] = normalized;
      continue;
    }
    fragment.appendChild(probe);
    probes.push([key, probe]);
  }
  if (!probes.length) return colors;
  const conversions = [];
  root.appendChild(fragment);
  try {
    for (const [key, probe] of probes) {
      const color = view.getComputedStyle(probe).color;
      if (/^rgba?\(/.test(color)) {
        colors[key] = color;
        continue;
      }
      conversions.push([key, color]);
    }
    if (conversions.length) {
      // Read back relative and wide-gamut colors as sRGB in one strip.
      const canvas = doc.createElement("canvas");
      canvas.width = conversions.length;
      canvas.height = 1;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      for (const [index, [, color]] of conversions.entries()) {
        context.fillStyle = color;
        context.fillRect(index, 0, 1, 1);
      }
      const pixels = context.getImageData(0, 0, canvas.width, 1).data;
      for (const [index, [key]] of conversions.entries()) {
        const offset = index * 4;
        const [r, g, b, a] = pixels.subarray(offset, offset + 4);
        colors[key] = `rgba(${r}, ${g}, ${b}, ${a / 255})`;
      }
    }
    return colors;
  } finally {
    for (const [, probe] of probes) probe.remove();
  }
};
