import { EXTRA_GAUGE_KEYS, type ExtraGaugeKey } from "../types";

/** every extra gauge at zero (see EXTRA_GAUGE_KEYS: ONE list, no hand copies) */
export const zeroGauges = () =>
  Object.fromEntries(EXTRA_GAUGE_KEYS.map((k) => [k, 0])) as Record<ExtraGaugeKey, number>;

/** the extra gauges of a bucket that may omit some (absent = 0) */
export const gaugesOf = (b: Partial<Record<ExtraGaugeKey, number | null>> | undefined) =>
  Object.fromEntries(
    EXTRA_GAUGE_KEYS.map((k) => [k, b?.[k] ?? 0])
  ) as Record<ExtraGaugeKey, number>;

/**
 * Selectable completion gauges (one bar layer each). The legend groups them:
 * grades, global-top tiers (cumulative shades), country #1, the yellow
 * country portion is overlaid on the played portion.
 */
export const GAUGES = [
  { id: "fc", vis: "fc", label: "FC / PFC", cls: "bar-fill-blue", color: "#5aa8f0", group: 0 },
  { id: "nonfc", vis: "nonfc", label: "non-FC", cls: "bar-fill-nonfc", color: "#8b90a8", group: 0 },
  // lazer's own grade colours (OsuColour.ForRank), best first
  { id: "ss", vis: "ss", label: "SS", cls: "bar-fill-ss", color: "#de31ae", group: 1 },
  { id: "gradeS", vis: "gradeS", label: "S", cls: "bar-fill-gs", color: "#02b5c3", group: 1 },
  { id: "gradeA", vis: "gradeA", label: "A", cls: "bar-fill-ga", color: "#88da20", group: 1 },
  { id: "gradeB", vis: "gradeB", label: "B", cls: "bar-fill-gb", color: "#e3b130", group: 1 },
  { id: "gradeC", vis: "gradeC", label: "C", cls: "bar-fill-gc", color: "#ff8e5d", group: 1 },
  { id: "gradeD", vis: "gradeD", label: "D", cls: "bar-fill-gd", color: "#ff5a5a", group: 1 },
  { id: "onem", vis: "onem", label: "1M", cls: "bar-fill-onem", color: "#f06ec8", group: 1, maniaOnly: true },
  // violet ramp: the old orange-to-red one collided with the B/C/D grades
  { id: "top1", vis: "top1", label: "Top 1", cls: "bar-fill-t1", color: "#9612e8", group: 2 },
  { id: "top8", vis: "top8", label: "Top 8", cls: "bar-fill-t8", color: "#7348dc", group: 2 },
  { id: "top15", vis: "top15", label: "Top 15", cls: "bar-fill-t15", color: "#8a67e2", group: 2 },
  { id: "top25", vis: "top25", label: "Top 25", cls: "bar-fill-t25", color: "#a186e8", group: 2 },
  { id: "top50", vis: "top50", label: "Top 50", cls: "bar-fill-t50", color: "#b8a5ee", group: 2 },
  { id: "top100", vis: "top100", label: "Top 100", cls: "bar-fill-t100", color: "#cfc4f3", group: 2 },
  { id: "country", vis: "country", label: "#1", cls: "bar-fill-gold", color: "#e8c84a", group: 3 },
] as const satisfies readonly {
  id: string; vis: string; label: string; cls: string; color: string;
  group: number; maniaOnly?: boolean;
}[];

export type GaugeId = (typeof GAUGES)[number]["id"];

export const GAUGES_HIDDEN_DEFAULT = [
  "nonfc", "gradeD", "gradeC", "gradeB", "gradeA", "gradeS", "ss",
  "top1", "top8", "top15", "top25", "top50", "top100",
];

/** Colored, clickable legend: teaches the color of each gauge AND toggles it.
 * Left-aligned, one cluster per family: grades | global tops | country #1. */
export function GaugeLegend({
  isHidden,
  onToggle,
  ruleset = 0,
  countryLabel = "#1",
}: {
  isHidden: (id: string) => boolean;
  onToggle: (id: string) => void;
  ruleset?: number;
  countryLabel?: string;
}) {
  const groups = [0, 1, 2, 3].map((gr) =>
    GAUGES.filter(
      (g) => g.group === gr && (!("maniaOnly" in g) || ruleset === 3)
    )
  );
  return (
    <div className="gauge-legend">
      {groups.map((gs, i) => (
        <div key={i} className="gauge-group">
          {gs.map((g) => (
            <button
              key={g.vis}
              className={`chip gauge-chip${isHidden(g.vis) ? " off" : ""}`}
              onClick={() => onToggle(g.vis)}
              title={`${isHidden(g.vis) ? "Show" : "Hide"} the ${g.label} gauge`}
            >
              <span className="gauge-dot" style={{ background: g.color }} />
              {g.id === "country" ? countryLabel : g.label}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
