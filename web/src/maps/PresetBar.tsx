import { useState } from "react";
import type { SortSpec } from "../App";
import { DEFAULT_FILTERS, type Filters, normalizeFilters } from "../types";
import { appConfirm } from "../ui/dialogs";
import { NamePrompt } from "../ui/NamePrompt";

interface SavedPreset {
  label: string;
  filters: Filters;
  sort: SortSpec;
}

/** Ready-made searches: what they filter on, on top of the current mode and pool. */
const QUICK_FILTERS: { label: string; title: string; filters: Partial<Filters>; sort: SortSpec }[] = [
  {
    label: "Unplayed",
    title: "Maps without a pass, easiest first",
    filters: { played: "unplayed" },
    sort: [{ id: "star_rating", desc: false }],
  },
  {
    label: "FC within reach",
    title: "Best is not an FC, with 2 misses at most",
    filters: { fcState: ["2"], hits: { miss: { min: "", max: "2" } } },
    sort: [{ id: "star_rating", desc: false }],
  },
  {
    label: "Snipe list",
    title: "Played maps whose country #1 is not yours",
    filters: { countryFirst: "no" },
    sort: [{ id: "star_rating", desc: false }],
  },
  {
    label: "Most to gain",
    title: "Played maps with the most score left",
    filters: { played: "played" },
    sort: [{ id: "missing", desc: true }],
  },
];

function loadCustom(): SavedPreset[] {
  try {
    return JSON.parse(localStorage.getItem("customPresets") ?? "[]");
  } catch {
    return [];
  }
}

export function PresetBar({
  filters,
  sort,
  onApply,
}: {
  filters: Filters;
  sort: SortSpec;
  onApply: (f: Filters, s: SortSpec) => void;
}) {
  const [custom, setCustom] = useState<SavedPreset[]>(loadCustom);

  const [namingOpen, setNamingOpen] = useState(false);
  const saveCurrent = (name: string) => {
    const next = [
      ...custom.filter((c) => c.label !== name),
      { label: name, filters, sort },
    ];
    setCustom(next);
    localStorage.setItem("customPresets", JSON.stringify(next));
  };

  const removeCustom = (label: string) => {
    const next = custom.filter((c) => c.label !== label);
    setCustom(next);
    localStorage.setItem("customPresets", JSON.stringify(next));
  };

  // what you look at (mode, ruleset, pool, keys) is not a filter: a quick
  // filter replaces the filters and keeps the rest
  const applyQuick = (q: (typeof QUICK_FILTERS)[number]) =>
    onApply(
      {
        ...DEFAULT_FILTERS,
        mode: filters.mode,
        ruleset: filters.ruleset,
        pool: filters.pool,
        keys: filters.keys,
        ...q.filters,
      },
      q.sort
    );

  return (
    <div className="presetbar">
      <span className="presetbar-label" title="Searches in one click: filters and sort">
        Presets
      </span>
      {QUICK_FILTERS.map((q) => (
        <button key={q.label} className="chip chip-quick" title={q.title} onClick={() => applyQuick(q)}>
          {q.label}
        </button>
      ))}
      {custom.map((p) => (
        <span key={p.label} className="chip chip-custom">
          <button className="chip-apply" onClick={() => onApply(normalizeFilters({ ...p.filters, mode: filters.mode }), p.sort)}>
            {p.label}
          </button>
          <button
            className="chip-del"
            title="Delete this preset"
            onClick={() => {
              if (appConfirm(`Delete preset “${p.label}”?`)) removeCustom(p.label);
            }}
          >
            ✕
          </button>
        </span>
      ))}
      <button
        className="chip chip-save"
        title="Save the current filters and sort as a preset"
        onClick={() => setNamingOpen(true)}
      >
        Save current filters
      </button>
      {namingOpen && (
        <NamePrompt
          title="Preset name (current filters + sort)"
          initial=""
          submitLabel="Save preset"
          onClose={() => setNamingOpen(false)}
          onSubmit={saveCurrent}
        />
      )}
    </div>
  );
}
