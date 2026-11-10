import { useQuery } from "@tanstack/react-query";
import { memo, useEffect, useMemo, useState } from "react";
import type { DashScope } from "../api/scope";
import { fetchSessions, type SessionEntry } from "../api/sessions";
import { fmtCompact, fmtDate, fmtNum } from "../lib/format";
import { getLocal } from "../lib/storage";
import type { PoolMode } from "../types";
import { PanelSkeleton } from "../ui/Skeleton";
import { dur, hm, SessionDetail } from "./SessionDetail";

/** sortable columns of the session list */
const COLS: {
  id: string;
  label: string;
  num?: boolean;
  key: (s: SessionEntry) => number | string | null;
}[] = [
  { id: "date", label: "Date", key: (s) => s.start },
  { id: "dur", label: "Duration", num: true, key: (s) => s.sec },
  { id: "plays", label: "Scores", num: true, key: (s) => s.plays },
  { id: "bests", label: "Bests", num: true, key: (s) => s.bests },
  { id: "clears", label: "New", num: true, key: (s) => s.newClears },
  { id: "score", label: "Score", num: true, key: (s) => s.classic },
  { id: "pp", label: "Best pp", num: true, key: (s) => s.maxPp },
];

const PAGE = 100;

/**
 * Play sessions, reconstructed server-side from the score timestamps (fails
 * included, split on a one-hour silence). Master list (sortable, filterable,
 * paged) on the left, the selected session unfolded on the right. All-time
 * like the records, so the whole panel dims under the time machine.
 */
export const SessionsPanel = memo(function SessionsPanel({
  ruleset = 0,
  pool = "all",
  keys = [],
  scope = "all",
  dimmed = false,
}: {
  ruleset?: number;
  pool?: PoolMode;
  keys?: string[];
  scope?: DashScope;
  dimmed?: boolean;
}) {
  // session split, persisted: how long a silence starts a new sitting
  const [gapMin, setGapMinState] = useState(() => {
    const v = Number(getLocal("sess-gap"));
    return Number.isFinite(v) && v > 0 ? v : 60;
  });
  const setGapMin = (v: number) => {
    localStorage.setItem("sess-gap", String(v));
    setGapMinState(v);
  };
  const { data } = useQuery({
    queryKey: ["sessions", ruleset, pool, keys, scope, gapMin],
    queryFn: () => fetchSessions(ruleset, pool, keys, scope, gapMin),
    refetchInterval: 60_000,
    placeholderData: (prev) => prev,
  });
  const [sort, setSort] = useState({ id: "date", desc: true });
  const [page, setPage] = useState(0);
  const [sel, setSel] = useState<SessionEntry | null>(null);
  const shown = useMemo(() => {
    const col = COLS.find((c) => c.id === sort.id) ?? COLS[0];
    return [...(data?.sessions ?? [])]
      .sort((a, b) => {
        const x = col.key(a);
        const y = col.key(b);
        if (x == null) return y == null ? 0 : 1; // nulls last, both directions
        if (y == null) return -1;
        const cmp =
          typeof x === "string" ? x.localeCompare(String(y)) : Number(x) - Number(y);
        return sort.desc ? -cmp : cmp;
      });
  }, [data?.sessions, sort]);
  const pages = Math.max(1, Math.ceil(shown.length / PAGE));
  const pageSafe = Math.min(page, pages - 1);
  // the latest session opens by itself: the tab never lands on an empty pane
  useEffect(() => {
    if (sel == null && data && data.sessions.length > 0) setSel(data.sessions[0]);
  }, [sel, data]);
  if (!data) return <PanelSkeleton lines={10} />;
  const s = data.summary;
  if (s.count === 0)
    return <div className="panel">No session yet: sessions appear as scores land.</div>;
  return (
    <div className={`panel sessions-panel${dimmed ? " tm-dim" : ""}`}>
      <div className="sess-summary">
        <h3>Sessions</h3>
        <span className="mm-stat"><b>{fmtNum(s.count)}</b> sessions</span>
        <span className="mm-stat">longest <b>{dur(s.longestSec)}</b></span>
        <span className="mm-stat">average <b>{dur(s.avgSec)}</b></span>
        <span className="mm-stat"><b>{s.avgPlays.toFixed(1)}</b> plays / session</span>
        <label className="sess-gap" title="A longer silence than this starts a new session">
          split after
          <select value={gapMin} onChange={(e) => setGapMin(Number(e.target.value))}>
            {[15, 30, 45, 60, 90, 120].map((g) => (
              <option key={g} value={g}>{g} min</option>
            ))}
          </select>
        </label>
      </div>
      <div className="sess-layout">
        <div className="sess-master">
          <div className="sess-tools">
            <div className="sess-pager">
              <button disabled={pageSafe === 0} onClick={() => setPage(pageSafe - 1)}>
                ‹
              </button>
              <span>
                {pageSafe + 1} / {pages}
              </span>
              <button
                disabled={pageSafe >= pages - 1}
                onClick={() => setPage(pageSafe + 1)}
              >
                ›
              </button>
            </div>
          </div>
          <div className="sess-rows">
          <div className="sess-row sess-head">
            {COLS.map((c) => (
              <button
                key={c.id}
                className={`sess-th ${c.num ? "num" : ""} ${sort.id === c.id ? "on" : ""}`}
                title="Click to sort"
                onClick={() => {
                  setSort((p) =>
                    p.id === c.id ? { id: c.id, desc: !p.desc } : { id: c.id, desc: true }
                  );
                  setPage(0);
                }}
              >
                {c.label}
                {sort.id === c.id ? (sort.desc ? " ▼" : " ▲") : ""}
              </button>
            ))}
          </div>
          {shown.slice(pageSafe * PAGE, pageSafe * PAGE + PAGE).map((x) => (
            <div
              key={x.start}
              className={`sess-row${sel?.start === x.start ? " sel" : ""}`}
              onClick={() => setSel(x)}
            >
              <span>
                {fmtDate(x.start)} <i>{hm(x.start)}</i>
              </span>
              <span className="num">{dur(x.sec)}</span>
              <span className="num">{fmtNum(x.plays)}</span>
              <span className="num">{x.bests > 0 ? fmtNum(x.bests) : "-"}</span>
              <span className="num">{x.newClears > 0 ? fmtNum(x.newClears) : "-"}</span>
              <span className="num">{x.classic > 0 ? fmtCompact(x.classic) : "-"}</span>
              <span className="num">{x.maxPp != null ? `${x.maxPpEst ? "~" : ""}${x.maxPp.toFixed(2)}pp` : "-"}</span>
            </div>
          ))}
          </div>
        </div>
        {sel != null && (
          <SessionDetail
            session={sel}
            ruleset={ruleset}
            pool={pool}
            keys={keys}
            scope={scope}
          />
        )}
      </div>
    </div>
  );
});
