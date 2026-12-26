/** String helpers shared by the drawings and the markdown. */

/** Escapes for both XML and the HTML GitHub allows in markdown — the same five
 *  characters matter in each, so one function covers both. */
export const escapeXml = (s) => String(s).replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** Punctuation GitHub could read as Markdown, HTML, a mention, a reference, an
 *  emoji, math or a link. */
const ACTIVE_CHARS = /[&<>"'`|@#*_~[\]()\\!$:.]/g;

/**
 * One line of untrusted text, such as a commit message, made inert for the
 * generated markdown: first line only, control and format characters removed,
 * cut to `max` characters, and every active character written as an entity.
 */
export function escapeUntrusted(s, max = 72) {
  const line = String(s).split(/[\r\n\u2028\u2029]/)[0]
    .replace(/\t/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .trim();
  const chars = [...line];
  const cut = chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : line;
  return cut.replace(ACTIVE_CHARS, (c) => `&#${c.codePointAt(0)};`);
}

/** 1959 → "2k", 621 → "621". Thousands are rounded to one decimal below ten
 *  thousand and to none above, because a tile is read at a glance and the extra
 *  digit buys nothing at that size. */
export const formatCount = (n) => n >= 1000
  ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`.replace(".0k", "k")
  : String(Math.round(n));

/** A label turned into a filename fragment. */
export const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
