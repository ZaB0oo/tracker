/** Metric posts: milestones crossed after a poll, and the manual "post progress" button. */
import { getDb, getState, setState } from "../db/db.js";
import { evalMetric } from "../logic/metricEval.js";
import type { MetricParams } from "../logic/metrics.js";
import { type Embed, enqueue, logError } from "./delivery.js";
import { PINK } from "./embeds.js";
import { getWebhookUrls, hasKindTarget, migrateGlobalToggles } from "./webhooks.js";

/**
 * Metric milestone notifications: after a poll tick that brought new scores,
 * every stored metric is re-evaluated (cached by scores version, so this is
 * one aggregate query per metric); crossing a step boundary posts one embed.
 * Countdown metrics notify on the way DOWN. The last notified boundary lives
 * in the state table, seeded silently on the first pass so enabling the
 * option never replays history; regressions (a score wipe) just move the
 * baseline without posting.
 *
 * Anti-spam: a metric with a tiny step (one point of ranked score...) would
 * otherwise post on every poll tick, so each metric notifies at most once
 * per cooldown window. A crossing inside the window keeps its floor stamp
 * and is retried at the next poll once the window has passed.
 */
const MILESTONE_COOLDOWN_MS = 30 * 60_000;

const fmtInt = (n: number) => Math.round(n).toLocaleString("en-US");

/**
 * Text gauge rendered inside an inline code span: smooth 1/8-block precision,
 * the empty track is the code background itself. `█████████▎        `
 */
const PARTIAL = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];

const bar = (pct: number, w: number): string => {
  const units = Math.round((Math.max(0, Math.min(100, pct)) / 100) * w * 8);
  const full = Math.floor(units / 8);
  const part = PARTIAL[units - full * 8];
  return `${"█".repeat(full)}${part}${" ".repeat(Math.max(0, w - full - (part ? 1 : 0)))}`;
};

const gauge = (pct: number, w = 34): string => `\`${bar(pct, w)}\``;

const BREAKDOWN_HEAD: Record<string, string> = {
  sr: "By star rating",
  year: "By year",
  length: "By length",
  combo: "By max combo",
  ar: "By AR",
  od: "By OD",
  cs: "By CS",
  hp: "By HP",
};

/** same bucket labels as the metric card */
function bucketLabel(dim: string, bucket: number | string): string {
  const n = Number(bucket);
  switch (dim) {
    case "sr":
      return n >= 10 ? "10★+" : `${n}–${n + 1}★`;
    case "year":
      return String(bucket);
    case "length":
      return n >= 10 ? "10 min+" : `${n}–${n + 1} min`;
    case "combo":
      return n >= 10 ? "2500+" : `${n * 250}–${(n + 1) * 250}`;
    default:
      return n >= 10 ? "10" : `${n}–${n + 1}`;
  }
}

/**
 * The embed shared by milestone notifications and the progress button: the
 * metric card in Discord form, overall gauge, next milestone and, for count
 * metrics, the per-bucket completion gauges of the card's breakdown.
 */
function metricEmbed(
  title: string,
  p: MetricParams,
  r: {
    count: number;
    total: number;
    step: number;
    byBucket: { bucket: number | string; value: number; total: number }[];
  },
  o: { headline?: string; conds?: string }
): Embed {
  const down = p.kind === "count" && p.descending === true;
  const lines: string[] = [];
  if (o.headline) lines.push(o.headline);
  if (p.kind === "count" && r.total > 0) {
    const pct = ((down ? r.total - r.count : r.count) / r.total) * 100;
    lines.push(
      `**${fmtInt(r.count)}**${down ? " left" : ""} / ${fmtInt(r.total)} (${pct.toFixed(2)}%${down ? " done" : ""})`
    );
    lines.push(gauge(pct));
  } else {
    lines.push(`**${fmtInt(r.count)}**${down ? " left" : ""}`);
  }
  if (r.step > 0) {
    const next = down
      ? Math.max(0, (Math.ceil(r.count / r.step) - 1) * r.step)
      : (Math.floor(r.count / r.step) + 1) * r.step;
    const pct =
      p.stepPct === true && p.kind === "count" && r.total > 0
        ? ` (${((next / r.total) * 100).toFixed(1)}%)`
        : "";
    lines.push(`Next milestone: **${fmtInt(next)}**${pct}`);
  }
  // final goal (same webhook option as the milestones: kind "metric")
  if (!down && typeof p.goal === "number" && p.goal > 0) {
    lines.push(
      r.count >= p.goal
        ? `Final goal: **${fmtInt(p.goal)}**, reached!`
        : `Final goal: **${fmtInt(p.goal)}** (${Math.min((r.count / p.goal) * 100, 100).toFixed(1)}%)`
    );
  }
  if (p.kind === "count") {
    const dim = p.breakdown ?? "sr";
    const rows = r.byBucket.filter((b) => b.total > 0);
    if (rows.length > 0) {
      lines.push("", `**${BREAKDOWN_HEAD[dim] ?? "Breakdown"}**`);
      // one code span per row: label, bar and % align in the monospace font
      const lw = Math.max(...rows.map((b) => bucketLabel(dim, b.bucket).length));
      // every bucket is shown; the only cap is Discord's 4096-char description
      // (a whole 2007-2026 year breakdown fits with plenty of room)
      let used = lines.join("\n").length;
      let dropped = 0;
      for (const b of rows) {
        const pct = ((down ? b.total - b.value : b.value) / b.total) * 100;
        const row = `\`${bucketLabel(dim, b.bucket).padEnd(lw)} ${bar(pct, 20)}\` **${pct.toFixed(1)}%** · ${fmtInt(b.value)}${down ? " left" : ""} / ${fmtInt(b.total)}`;
        if (used + row.length + 30 > 3900) {
          dropped++;
          continue;
        }
        used += row.length + 1;
        lines.push(row);
      }
      if (dropped > 0) lines.push(`… ${fmtInt(dropped)} more`);
    }
  }
  const embed: Embed = {
    title: title.slice(0, 256),
    description: lines.join("\n").slice(0, 4000),
    color: PINK,
  };
  if (o.conds) embed.footer = { text: o.conds.slice(0, 2048) };
  return embed;
}

export function notifyMetricMilestones(): void {
  migrateGlobalToggles();
  // no metric-subscribed webhook: bail BEFORE stamping cooldowns, otherwise
  // a crossed milestone is consumed by a message that reaches zero channels
  if (!hasKindTarget("metric")) return;
  try {
    const rows = getDb()
      .prepare("SELECT id, name, params FROM metrics ORDER BY sort_order, id")
      .all() as { id: number; name: string; params: string }[];
    for (const r of rows) {
      let p: MetricParams;
      try {
        p = JSON.parse(r.params) as MetricParams;
      } catch {
        continue;
      }
      const result = evalMetric(p, "month");
      const { count, step } = result;
      if (!(step > 0)) continue;
      const down = p.kind === "count" && p.descending === true;
      // bucket index of the current count: floor going up, CEIL going down,
      // so landing exactly on a multiple counts as reaching it in both
      // directions (a countdown hitting "200 left" dead on used to be missed).
      // Completion (the whole pool: 0 left, or count = total) is its own
      // virtual bucket past the last step boundary, otherwise a pool whose
      // size is not a multiple of the step would finish silently.
      const rawBuck = down ? Math.ceil(count / step) : Math.floor(count / step);
      const done =
        p.kind === "count" &&
        result.total > 0 &&
        (down ? count <= 0 : count >= result.total);
      const buck = done ? (down ? -1 : rawBuck + 1) : rawBuck;
      const key = `metric_notify_floor_${r.id}`;
      const prevRaw = getState(key);
      // the step is stored with the bucket: bucket indices are meaningless
      // across steps, so an edited step (or a % step drifting as the pool
      // grows) re-baselines silently instead of posting phantom milestones
      const stamp = `${buck}@${step}`;
      if (stamp === prevRaw) continue;
      if (prevRaw == null || prevRaw === "") {
        setState(key, stamp); // baseline, no replay
        continue;
      }
      const [prevBuckRaw, prevStepRaw] = prevRaw.split("@");
      const prev = Number(prevBuckRaw);
      const progressed =
        Number.isFinite(prev) &&
        (prevStepRaw == null || Number(prevStepRaw) === step) &&
        (down ? buck < prev : buck > prev);
      if (!progressed) {
        setState(key, stamp); // re-baseline: edited step, or a regression
        continue;
      }
      const atKey = `metric_notify_at_${r.id}`;
      const lastAt = Date.parse(getState(atKey) ?? "");
      if (Number.isFinite(lastAt) && Date.now() - lastAt < MILESTONE_COOLDOWN_MS)
        continue; // absorbed: the stamp stays put, the next poll retries
      // the stamp advances only when a post is actually enqueued: a crossing
      // absorbed by the cooldown used to be shown only if a later one came
      setState(key, stamp);
      setState(atKey, new Date().toISOString());
      enqueue({
        kind: "metric",
        embeds: [
          metricEmbed(`Milestone: ${r.name}`, p, result, {
            headline: done
              ? down
                ? "**Completed**: 0 left"
                : `**Completed**: ${fmtInt(result.total)} / ${fmtInt(result.total)}`
              : down
                ? `Down to **${fmtInt(buck * step)}** left`
                : `**${fmtInt(buck * step)}** reached`,
          }),
        ],
      });
    }
  } catch (e) {
    logError(e, "discord metric milestones");
  }
}

/**
 * "Post progress" button on a metric card: one embed with the current state
 * and the next milestone. Server-side cooldown (shared by all metrics) so the
 * button cannot be spammed into the webhook. Returns an error string, or null.
 */
export const PROGRESS_COOLDOWN_MS = 60_000;

/** "retry in Xs" while the key was stamped less than ms ago, else null */
export function cooldownLeft(key: string, ms: number): string | null {
  const last = Date.parse(getState(key) ?? "");
  if (Number.isFinite(last) && Date.now() - last < ms) {
    const left = Math.ceil((ms - (Date.now() - last)) / 1000);
    return `cooldown: retry in ${left}s`;
  }
  return null;
}

export const stampCooldown = (key: string): void =>
  setState(key, new Date().toISOString());

/** failed sends give the slot back: fixing a bad URL retries instantly */
export const liftCooldown = (key: string): void => setState(key, "");

export function notifyMetricProgress(id: number, conds?: string): string | null {
  migrateGlobalToggles();
  if (getWebhookUrls().length === 0) return "no webhook URL configured";
  if (!hasKindTarget("metric")) return "no webhook receives metric posts (see the Milestones column)";
  const r = getDb()
    .prepare("SELECT id, name, params FROM metrics WHERE id = ?")
    .get(id) as { id: number; name: string; params: string } | undefined;
  if (!r) return "metric not found";
  // per metric: posting one metric's progress never locks the others
  const key = `metric_button_at_${id}`;
  const wait = cooldownLeft(key, PROGRESS_COOLDOWN_MS);
  if (wait) return wait;
  let p: MetricParams;
  try {
    p = JSON.parse(r.params) as MetricParams;
  } catch {
    return "corrupt metric";
  }
  const result = evalMetric(p, "month");
  stampCooldown(key);
  enqueue({ kind: "metric", embeds: [metricEmbed(`Metric: ${r.name}`, p, result, { conds })] });
  return null;
}
