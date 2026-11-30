const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const wholeCompact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 0 });
const exact = new Intl.NumberFormat("en");

/** Keep small counts exact and larger counts short, using consistent K/M units. */
export function formatCount(value) {
  if (!Number.isSafeInteger(value) || value < 1000) return String(value);
  const magnitude = 1000 ** Math.floor(Math.log10(value) / 3);
  return (value / magnitude < 10 ? compact : wholeCompact).format(value);
}

/** Full counts accompany compact labels in tooltips and accessible names. */
export function formatExactCount(value) {
  return Number.isSafeInteger(value) ? exact.format(value) : String(value);
}
