/**
 * The repositories holding the latest commits, one row each. HTML, like the
 * stack, so that no Markdown is read inside a cell. The message is the link to
 * its commit, which also keeps GitHub from autolinking anything within it.
 */

import { escapeUntrusted, escapeXml } from "../text.mjs";

export class LatelyTable {
  static render(entries, links) {
    const cell = (content, attrs = "") => `<td${attrs}><sub>${content}</sub></td>`;
    const head = ["Repository", "Last commit", "Date", "Commits, 30 days"]
      .map((h) => `<th align="left"><sub>${h}</sub></th>`).join("");

    const rows = entries.map((e) => {
      const message = e.message === null ? "" : escapeUntrusted(e.message);
      return `<tr>${[
        cell(`<a href="${links.repo(e.repo)}">${escapeXml(e.label)}</a>`),
        cell(message ? `<a href="${escapeXml(e.url)}">${message}</a>` : "—"),
        cell(escapeXml(e.date.slice(0, 10)), ' nowrap'),
        cell(String(Number(e.commits30d)), ' align="right"'),
      ].join("")}</tr>`;
    }).join("\n");

    return `<table width="100%">\n<tr>${head}</tr>\n${rows}\n</table>`;
  }
}
