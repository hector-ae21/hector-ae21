/**
 * The last 30 days, day by day: how much I committed, and where.
 *
 * One time axis shared by two panels. The columns on top count every repository;
 * the rows below are the latest ones, a cell per day. Quiet days keep their
 * slot, so the gaps read as gaps.
 */

import { Drawing, MOTION } from "./drawing.mjs";
import { clipLabel } from "../text.mjs";

const W = 1060;
const LABEL_W = 230;
const DATE_W = 56;
const PLOT_TOP = 40;
const PLOT_H = 80;
const ROWS_TOP = PLOT_TOP + PLOT_H + 14;
const ROW_H = 20;
const CELL_H = 14;
const GAP = 3;
const RADIUS = 3;
const DAY_TICKS = 6;
const LEGEND_CELL = 12;
const DAY_MS = 86400000;

/** Brand opacity of the four filled cell steps, lightest first. */
export const LEVELS = [0.45, 0.63, 0.81, 1];

/** Columns grow from the baseline, which the shared bar animation cannot do. */
const COLUMN_MOTION = `<style>
@keyframes grow-up{from{transform:scaleY(0)}}
.column{transform-box:fill-box;transform-origin:center bottom;animation:grow-up .9s cubic-bezier(.22,1,.36,1) var(--d,0s) both}
@media (prefers-reduced-motion:reduce){
.column{animation:none;transform:none}
}
</style>`;

/** The quartiles (nearest rank) of the non-zero values: the upper bounds of the
 *  three lighter steps. */
export function quartiles(values) {
  const sorted = values.filter((v) => v > 0).sort((a, b) => a - b);
  return [1, 2, 3].map((k) => sorted[Math.ceil((k * sorted.length) / 4) - 1] ?? 0);
}

/** 0 for an empty day, otherwise the step from 1 to 4. */
export function level(value, limits) {
  return value > 0 ? 1 + limits.filter((limit) => value > limit).length : 0;
}

export class RecentChart extends Drawing {
  /**
   * @param activity `{ start, total, rows }`: the first day as YYYY-MM-DD, the
   *                 commits of each day across all repositories, and one
   *                 `{ label, days, lastCommit }` per row, latest first.
   */
  constructor(theme, activity, title = "") {
    super(theme);
    this.activity = activity;
    this.title = title;
  }

  render() {
    const th = this.theme;
    const head = this.text(0, 16, this.title, { size: 12, weight: 700, fill: th.primary });
    const { total, rows } = this.activity;

    if (!total.some((n) => n > 0)) {
      return this.canvas(W, 88, `<g>${head}
${this.text(W / 2, 62, "No data yet", { size: 12, fill: th.muted, anchor: "middle" })}</g>`);
    }

    const slot = (W - LABEL_W - DATE_W) / total.length;
    const x = (i) => LABEL_W + i * slot + GAP / 2;
    const axisY = ROWS_TOP + rows.length * ROW_H + 8;

    return this.canvas(W, axisY + 28, `${MOTION}
${COLUMN_MOTION}
<g>
${head}
${this.#columns(total, x, slot - GAP)}
${this.#rows(rows, x, slot - GAP)}
${this.#dayLabels(total.length, x, slot - GAP, axisY)}
${this.#legend(axisY + 20)}
</g>`);
  }

  #columns(total, x, width) {
    const th = this.theme;
    const base = PLOT_TOP + PLOT_H;
    const max = Math.max(...total);
    // Headroom enough for the peak label to clear the top gridline.
    const niceMax = Math.max(2, Math.ceil((max * 1.25) / 2) * 2);
    const height = (v) => Math.max(2, (v / niceMax) * PLOT_H);
    const peak = total.lastIndexOf(max);

    const grid = [niceMax / 2, niceMax].map((v) => {
      const y = base - (v / niceMax) * PLOT_H;
      return `<line x1="${LABEL_W}" y1="${y}" x2="${W - DATE_W}" y2="${y}" stroke="${th.grid}" stroke-width="1"/>`;
    }).join("\n");

    const columns = total.map((v, i) => {
      if (!v) return "";
      const h = height(v);
      const r = Math.min(RADIUS + 1, h);
      const left = x(i).toFixed(1), right = (x(i) + width).toFixed(1), top = (base - h).toFixed(1);
      return `<path class="column" style="${this.delay(i, 0.015)}" d="M${left},${base}V${(base - h + r).toFixed(1)}Q${left},${top} ${(x(i) + r).toFixed(1)},${top}H${(x(i) + width - r).toFixed(1)}Q${right},${top} ${right},${(base - h + r).toFixed(1)}V${base}Z" fill="${th.brand}"/>`;
    }).filter(Boolean).join("\n");

    return `${this.text(0, base - 4, "All repositories", { size: 11, weight: 600, fill: th.primary })}
${grid}
${columns}
<line x1="${LABEL_W}" y1="${base}" x2="${W - DATE_W}" y2="${base}" stroke="${th.axis}" stroke-width="1"/>
<g class="fade" style="--d:.5s">${this.text((x(peak) + width / 2).toFixed(1), (base - height(max) - 4).toFixed(1), String(max), { size: 10, weight: 600, fill: th.secondary, anchor: "middle" })}</g>`;
  }

  #rows(rows, x, width) {
    const th = this.theme;
    const limits = quartiles(rows.flatMap((r) => r.days));

    return rows.map((row, i) => {
      const y = ROWS_TOP + i * ROW_H;
      const cells = row.days.map((v, d) => this.#cell(x(d).toFixed(1), y, width.toFixed(1), CELL_H, level(v, limits))).join("\n");
      return `<g class="fade" style="--d:${(0.2 + i * 0.07).toFixed(2)}s">
${this.text(0, y + 11, clipLabel(row.label, LABEL_W), { size: 11, weight: 600, fill: th.primary })}
${cells}
${this.text(W, y + 11, this.#date(row.lastCommit), { size: 10, fill: th.muted, anchor: "end" })}
</g>`;
    }).join("\n");
  }

  #cell(x, y, width, height, step) {
    const paint = step
      ? `fill="${this.theme.brand}" fill-opacity="${LEVELS[step - 1]}"`
      : `fill="${this.theme.grid}"`;
    return `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${RADIUS}" ${paint}/>`;
  }

  /** Evenly spaced, the outer two flush with the ends of the axis. */
  #dayLabels(days, x, width, y) {
    const start = Date.parse(this.activity.start);
    return Array.from({ length: DAY_TICKS }, (_, k) => {
      const i = Math.round((k / (DAY_TICKS - 1)) * (days - 1));
      const [at, anchor] = k === 0 ? [x(i), "start"]
        : k === DAY_TICKS - 1 ? [x(i) + width, "end"] : [x(i) + width / 2, "middle"];
      return this.text(at.toFixed(1), y, this.#date(start + i * DAY_MS), { size: 10, fill: this.theme.muted, anchor });
    }).join("\n");
  }

  #legend(y) {
    const muted = { size: 10, fill: this.theme.muted };
    const step = LEGEND_CELL + GAP;
    const left = W - 30 - (LEVELS.length + 1) * step;
    const cells = [0, ...LEVELS.keys()].map((_, i) =>
      this.#cell(left + i * step, y - 10, LEGEND_CELL, LEGEND_CELL, i)).join("\n");
    return `${this.text(left - 6, y, "Fewer", { ...muted, anchor: "end" })}
${cells}
${this.text(W, y, "More", { ...muted, anchor: "end" })}`;
  }

  /** "26 Dec", in UTC like the days themselves. */
  #date(value) {
    const date = new Date(value);
    const month = new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" });
    return `${date.getUTCDate()} ${month.format(date)}`;
  }
}
