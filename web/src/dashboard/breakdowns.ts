import type { Snapshot, SnapshotBucket } from "../api/dashboard";
import { rulesetStatFields } from "../lib/rulesets";
import type { Bucket, DistCounts, Filters, Stats } from "../types";
import type { DistRow } from "./CompletionBar";
import { gaugesOf } from "./gauges";

const statLabel = (b: number) => (b >= 10 ? "10" : `${b}–${b + 1}`);
/** mania key counts are exact integers, not ranges: 4K, 7K, 18K (dual stage) */
const keysLabel = (b: number) => `${b}K`;

/**
 * The completion panels of the Breakdowns tab (by star rating, rank year,
 * length, ...). The buckets are those of the live stats; under the time
 * machine their counts come from that day's snapshot instead.
 */
export function completionBreakdowns(
  data: Stats,
  snapshot: Snapshot | null,
  ruleset: number
): { title: string; rows: DistRow[] }[] {
  const snapDict = (rows: SnapshotBucket[] | undefined) =>
    new Map((rows ?? []).map((r) => [String(r.bucket), r]));
  const snapOf = (dim: keyof Snapshot) =>
    snapshot ? snapDict(snapshot[dim] as SnapshotBucket[]) : null;
  const over = (
    dict: Map<string, SnapshotBucket> | null,
    key: string | number,
    live: Omit<DistRow, "label">
  ): Omit<DistRow, "label"> => {
    if (!dict) return live;
    const sv = dict.get(String(key));
    return {
      total: sv?.total ?? 0,
      played: sv?.played ?? 0,
      fc: sv?.fc ?? 0,
      country: sv?.country ?? 0,
      ...gaugesOf(sv),
    };
  };
  const liveOf = (b: DistCounts): Omit<DistRow, "label"> => ({
    total: b.total, played: b.played, country: b.country, fc: b.fc,
    ...gaugesOf(b),
  });
  const bucketRows = (
    buckets: Bucket[],
    label: (b: number) => string,
    dict: Map<string, SnapshotBucket> | null,
    /** Maps filters selecting the bucket (double-click drill-down) */
    view?: (b: number) => Partial<Filters>
  ): DistRow[] =>
    buckets.map((b) => ({
      label: label(b.bucket),
      view: view?.(b.bucket),
      ...over(dict, b.bucket, liveOf(b)),
    }));
  // Every panel bucket maps back to a filter range. The server buckets by
  // truncation (CAST AS INTEGER), so a bucket is [b, b+1), but the table
  // filters are inclusive, hence an upper bound a hair short of the next
  // bucket (same epsilon as the score-curve drill-down). The capped last
  // bucket ("10★+", "2500+") simply drops its upper bound.
  const capped = (b: number, cap: number, lo: number, hi: number) =>
    b >= cap ? { min: String(lo), max: "" } : { min: String(lo), max: String(hi) };
  /** [b, b+1) expressed as an inclusive upper bound */
  const upTo = (b: number) => Math.round((b + 0.99999) * 100000) / 100000;
  return [
    {
      title: "star rating",
      rows: data.bySr.map((b) => ({
        label: b.sr >= 10 ? "10★+" : `${b.sr}★–${b.sr + 1}★`,
        view: {
          srMin: String(b.sr),
          srMax: b.sr >= 10 ? "" : String(upTo(b.sr)),
        },
        ...over(snapOf("bySr"), b.sr, liveOf(b)),
      })),
    },
    {
      title: "rank year",
      rows: data.byYear.map((b) => ({
        label: b.year,
        // the Maps tab filters on the ranked DATE; a full calendar year is
        // exactly what the panel buckets on
        view: { rankedFrom: `${b.year}-01-01`, rankedTo: `${b.year}-12-31` },
        ...over(snapOf("byYear"), b.year, liveOf(b)),
      })),
    },
    {
      title: "length",
      rows: bucketRows(
        data.byLen,
        (b) => (b >= 10 ? "10 min+" : `${b}–${b + 1} min`),
        snapOf("byLen"),
        // stored in seconds
        (b) => {
          const r = capped(b, 10, b * 60, (b + 1) * 60 - 1);
          return { lenMin: r.min, lenMax: r.max };
        }
      ),
    },
    {
      title: "max combo",
      rows: bucketRows(
        data.byCombo,
        (b) => (b >= 10 ? "2500+" : `${b * 250}–${(b + 1) * 250}`),
        snapOf("byCombo"),
        (b) => {
          const r = capped(b, 10, b * 250, (b + 1) * 250 - 1);
          return { comboMin: r.min, comboMax: r.max };
        }
      ),
    },
    ...(rulesetStatFields(ruleset).ar
      ? [
          {
            title: "AR",
            rows: bucketRows(data.byAr, statLabel, snapOf("byAr"), (b) => {
              const r = capped(b, 10, b, upTo(b));
              return { arMin: r.min, arMax: r.max };
            }),
          },
        ]
      : []),
    {
      title: "OD",
      rows: bucketRows(data.byOd, statLabel, snapOf("byOd"), (b) => {
        const r = capped(b, 10, b, upTo(b));
        return { odMin: r.min, odMax: r.max };
      }),
    },
    ...(rulesetStatFields(ruleset).cs
      ? [
          {
            title: rulesetStatFields(ruleset).csLabel,
            rows: bucketRows(
              data.byCs,
              ruleset === 3 ? keysLabel : statLabel,
              snapOf("byCs"),
              (b) => {
                // mania: this dimension IS the key count, an exact integer,
                // and its last bucket is 18K+ (dual-stage maps)
                const r =
                  ruleset === 3
                    ? capped(b, 18, b, b)
                    : capped(b, 10, b, upTo(b));
                return { csMin: r.min, csMax: r.max };
              }
            ),
          },
        ]
      : []),
    {
      title: "HP",
      rows: bucketRows(data.byHp, statLabel, snapOf("byHp"), (b) => {
        const r = capped(b, 10, b, upTo(b));
        return { hpMin: r.min, hpMax: r.max };
      }),
    },
  ];
}

/**
 * Rows of the playback-rate histogram. The snapshot replays the rate of the
 * best held at that date, so the panel follows the time machine like the others.
 */
export function rateBreakdown(data: Stats | undefined, snapshot: Snapshot | null): Stats["byRate"] {
  if (!snapshot) return data?.byRate ?? [];
  return (snapshot.byRate ?? []).map((r) => ({
    bucket: Number(r.bucket),
    played: r.played,
    fc: r.fc,
    pfc: r.pfc ?? 0,
    nonfc: r.nonfc ?? 0,
    ss: r.ss ?? 0,
    gradeS: r.gradeS ?? 0,
    gradeA: r.gradeA ?? 0,
    gradeB: r.gradeB ?? 0,
    gradeC: r.gradeC ?? 0,
    gradeD: r.gradeD ?? 0,
    country: r.country,
    onem: r.onem ?? 0,
    top1: r.top1 ?? 0,
    top8: r.top8 ?? 0,
    top15: r.top15 ?? 0,
    top25: r.top25 ?? 0,
    top50: r.top50 ?? 0,
    top100: r.top100 ?? 0,
  }));
}
