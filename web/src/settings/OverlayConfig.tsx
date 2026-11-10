import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { fetchMetrics } from "../api/metrics";
import type { PoolMode } from "../types";
import { useEscape } from "../lib/useEscape";
import { KeysChips } from "../ui/KeysChips";
import { PoolSeg } from "../ui/PoolSeg";

// Per-section items: hidden entries are encoded as "section.item" in ?hide=
// (a bare "section" hides the whole row).
const GRADE_ITEMS = [
  { id: "xh", label: "SSH" },
  { id: "x", label: "SS" },
  { id: "sh", label: "SH" },
  { id: "s", label: "S" },
  { id: "a", label: "A" },
  { id: "b", label: "B" },
  { id: "c", label: "C" },
  { id: "d", label: "D" },
];
// Each stat shows its TOTAL with the session gain as a green "+n".
const STAT_ITEMS = [
  { id: "timer", label: "Session timer" },
  { id: "clears", label: "Clears (+ completion %)" },
  { id: "fc", label: "FCs" },
  { id: "country", label: "Country #1" },
  { id: "global", label: "Global tops (top 1/8/15/25/50/100)" },
  { id: "ranked", label: "Ranked score" },
  { id: "last", label: "Last played map" },
];

function Section({
  title,
  children,
}: {
  title: React.ReactNode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mb-section">
      <button className="mb-section-head" onClick={() => setOpen((o) => !o)}>
        <span>{open ? "▾" : "▸"}</span> {title}
      </button>
      {open && <div className="mb-section-body">{children}</div>}
    </div>
  );
}

/** default card background, kept in sync with .ov-card in styles.css */
const DEFAULT_BG = "#17131f";
/** 0-100 -> two hex digits, so the colour travels as one #rrggbbaa token */
const alphaHex = (pct: number) =>
  Math.round((Math.min(Math.max(pct, 0), 100) / 100) * 255)
    .toString(16)
    .padStart(2, "0");

/**
 * Builds the OBS browser-source URL for the stream overlay. Selection is
 * encoded in the URL (?hide=…&metrics=…) because OBS browser sources don't
 * share localStorage with the app.
 */
export function OverlayConfig({
  onClose,
  ruleset = 0,
  pool: initialPool = "all",
  keys: initialKeys = [],
}: {
  onClose: () => void;
  ruleset?: number;
  /** defaults taken from the app's current view, editable here */
  pool?: PoolMode;
  keys?: string[];
}) {
  useEscape(onClose); // Esc closes the top-most modal
  const [pool, setPool] = useState<PoolMode>(initialPool);
  const [keys, setKeys] = useState<string[]>(initialKeys);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [metricIds, setMetricIds] = useState<Set<number>>(new Set());
  const [copied, setCopied] = useState(false);
  // Card background. The PAGE stays transparent whatever happens (OBS needs
  // that); this is the panel the stats sit on, so 0% opacity means the text
  // floats straight over the gameplay.
  const [bg, setBg] = useState(DEFAULT_BG);
  const [bgAlpha, setBgAlpha] = useState(100);
  const { data: metricsData } = useQuery({
    queryKey: ["metrics", "month"],
    queryFn: () => fetchMetrics("month"),
  });

  // a metric belongs to ONE ruleset: offering osu! metrics on a mania overlay
  // would put unrelated counters on stream
  const modeMetrics = (metricsData?.metrics ?? []).filter(
    (m) => (m.params.ruleset ?? 0) === ruleset
  );
  const hideParam = [...hidden].join(",");
  const metricsParam = [...metricIds].join(",");
  // Same origin as the app (works both in dev on :5173 and in prod on :3727).
  const url =
    `${window.location.origin}/?overlay=1` +
    (ruleset ? `&ruleset=${ruleset}` : "") +
    // only when they narrow something: keeps the URL readable
    (ruleset && pool !== "all" ? `&pool=${pool}` : "") +
    (ruleset === 3 && keys.length ? `&keys=${keys.join(",")}` : "") +
    (hideParam ? `&hide=${hideParam}` : "") +
    (metricsParam ? `&metrics=${metricsParam}` : "") +
    // only when it is not the default, like the other params
    (bg !== DEFAULT_BG || bgAlpha !== 100
      ? `&bg=${bg.slice(1)}${alphaHex(bgAlpha)}`
      : "");

  const toggle = (id: string) =>
    setHidden((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  const toggleMetric = (id: number) =>
    setMetricIds((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  /** Master checkbox for a whole row (stops click from folding the section). */
  const master = (id: string, label: string) => (
    <label className="mb-check" onClick={(e) => e.stopPropagation()}>
      <input type="checkbox" checked={!hidden.has(id)} onChange={() => toggle(id)} />
      {label}
    </label>
  );

  const itemList = (section: string, items: { id: string; label: string }[]) => (
    <div className="ov-items">
      {items.map((it) => (
        <label key={it.id} className="mb-check">
          <input
            type="checkbox"
            disabled={hidden.has(section)}
            checked={!hidden.has(`${section}.${it.id}`)}
            onChange={() => toggle(`${section}.${it.id}`)}
          />
          {it.label}
        </label>
      ))}
    </div>
  );

  return (
    <>
      <div className="menu-overlay modal-overlay" onClick={onClose} />
      <div className="adv-modal">
        <div className="adv-head">
          <h2>Stream overlay</h2>
          <button className="mm-close" onClick={onClose}>
            ✕
          </button>
        </div>
        <p className="adv-note">
          Pick what to show, then add a Browser source in OBS pointing at this
          URL (transparent background).
        </p>

        {ruleset !== 0 && (
          <div className="ov-pool">
            <PoolSeg value={pool} onChange={setPool} />
            {ruleset === 3 && <KeysChips value={keys} onChange={setKeys} />}
          </div>
        )}
        <div className="ov-items">
          {STAT_ITEMS.map((it) => (
            <label key={it.id} className="mb-check">
              <input
                type="checkbox"
                checked={!hidden.has(it.id)}
                onChange={() => toggle(it.id)}
              />
              {it.label}
            </label>
          ))}
        </div>
        <Section title={master("grades", "Grades (total + session gain)")}>
          {itemList("grades", GRADE_ITEMS)}
        </Section>

        {modeMetrics.length > 0 && (
          <Section title="Custom metrics">
            <div className="ov-items">
              {modeMetrics.map((m) => (
                <label key={m.id} className="mb-check">
                  <input
                    type="checkbox"
                    checked={metricIds.has(m.id)}
                    onChange={() => toggleMetric(m.id)}
                  />
                  {m.name}
                </label>
              ))}
            </div>
          </Section>
        )}

        <Section title="Background">
          <div className="ov-bg">
            <label>
              Colour
              <input type="color" value={bg} onChange={(e) => setBg(e.target.value)} />
            </label>
            <label>
              Opacity
              <input
                type="range"
                min={0}
                max={100}
                step={5}
                value={bgAlpha}
                onChange={(e) => setBgAlpha(Number(e.target.value))}
              />
              <b>{bgAlpha}%</b>
            </label>
            <button
              onClick={() => {
                setBg(DEFAULT_BG);
                setBgAlpha(100);
              }}
            >
              Reset
            </button>
            <span className="dim">
              0% leaves the stats over the game with no panel. For a capture
              that cannot key out transparency, pick your chroma colour here.
            </span>
          </div>
        </Section>

        <div className="ov-url">
          <input readOnly value={url} onFocus={(e) => e.target.select()} />
          <button
            className="primary"
            onClick={() => {
              void navigator.clipboard.writeText(url);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? "Copied!" : "Copy URL"}
          </button>
        </div>
        <div className="adv-actions">
          <button onClick={() => window.open(url, "osu-overlay", "width=760,height=220")}>
            Open preview
          </button>
          <button onClick={onClose}>Close</button>
        </div>
      </div>
    </>
  );
}
