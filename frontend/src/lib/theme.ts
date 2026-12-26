/** Ready-made colours of the settings page. null is the default look of the website. */
export const COLOR_PRESETS: { name: string; value: string | null }[] = [
  { name: "Default", value: null },
  { name: "Grey", value: "#b8b8b8" },
  { name: "Brown", value: "#dc8a5c" },
  { name: "Gold", value: "#d9b13b" },
  { name: "Red", value: "#ee7d78" },
  { name: "Pink", value: "#e57fb4" },
  { name: "Purple", value: "#a98bf0" },
  { name: "Blue", value: "#6fa3f5" },
  { name: "Teal", value: "#3fbfb8" },
  { name: "Green", value: "#6cc07a" },
  { name: "Lime", value: "#a9c94e" },
];
/** Swatch of the default look: the accent of :root in index.css. */
export const DEFAULT_SWATCH = "oklch(0.78 0.046 64)";
/** Stronger colours would swallow the status colours (online, warning, error). */
const MAX_CHROMA = 0.12;

/** Hue and strength of a #rrggbb colour (OKLCH). Its brightness does not matter: the page keeps its own, so text stays readable. */
export function hueAndChroma(hex: string): { hue: number; chroma: number } {
  const [r, g, b] = [1, 3, 5].map(start => {
    const value = parseInt(hex.slice(start, start + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const x = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const y = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { hue: (Math.atan2(y, x) * 180 / Math.PI + 360) % 360, chroma: Math.min(MAX_CHROMA, Math.hypot(x, y)) };
}

export function applyColor(color: string | null) {
  const { style } = document.documentElement;
  if (!color) { style.removeProperty("--hue"); style.removeProperty("--chroma"); return; }
  const { hue, chroma } = hueAndChroma(color);
  style.setProperty("--hue", hue.toFixed(1));
  style.setProperty("--chroma", chroma.toFixed(3));
}
