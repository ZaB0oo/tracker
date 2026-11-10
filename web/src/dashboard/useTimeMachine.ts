import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { fetchSnapshot, fetchTimeline, type Snapshot, type TimelinePoint } from "../api/dashboard";
import type { DashScope } from "../api/scope";
import type { PoolMode } from "../types";

export interface TimeMachine {
  /** one point per active day, the last one being today */
  points: TimelinePoint[];
  /** slider position; null = live */
  idx: number | null;
  setIdx: (idx: number | null) => void;
  /** the selected past day, null when live. Instant: it comes from the timeline */
  past: TimelinePoint | null;
  /** the selected day, debounced, for the panels that are heavy to redraw */
  dayDebounced: string | null;
  /** that day's replayed dashboard; null when live or while the first one loads */
  snapshot: Snapshot | null;
}

/**
 * The time machine of the dashboard: a slider over the account's history.
 * Counters that the timeline carries move with the slider at once; everything
 * else comes from a snapshot of the selected day, fetched as the slider moves.
 */
export function useTimeMachine(
  ruleset: number,
  pool: PoolMode,
  keys: string[],
  scope: DashScope
): TimeMachine {
  // per ruleset AND pool: one shared key served osu!'s history to every tab
  const { data: timeline } = useQuery({
    queryKey: ["timeline", ruleset, pool, keys, scope],
    queryFn: () => fetchTimeline(ruleset, pool, keys, scope),
    refetchInterval: 5 * 60_000,
  });
  const [tmIdx, setTmIdx] = useState<number | null>(null);
  // A scope/pool/mode switch swaps the timeline for one with different
  // points: keep the same DAY engaged instead of the same index (a shorter
  // series, loved has few event days, used to clamp the slider back to
  // live and quietly disengage the time machine)
  const prevTlRef = useRef<typeof timeline>(undefined);
  useEffect(() => {
    const prev = prevTlRef.current;
    prevTlRef.current = timeline;
    if (!timeline || !prev || prev === timeline || tmIdx == null) return;
    if (timeline.points.length < 2) {
      setTmIdx(null);
      return;
    }
    const day = prev.points[Math.min(tmIdx, prev.points.length - 1)]?.day;
    if (day == null) return;
    let j = 0;
    for (let k = 0; k < timeline.points.length; k++)
      if (timeline.points[k].day <= day) j = k;
    setTmIdx(Math.min(j, timeline.points.length - 2));
  }, [timeline, tmIdx]);
  const tmDay =
    tmIdx != null && timeline && tmIdx < timeline.points.length - 1
      ? timeline.points[tmIdx].day
      : null;
  // debounced day for the packs grid: its hundreds of dots re-rendered on
  // every slider tick for a query that is debounced anyway
  const [tmDayDeb, setTmDayDeb] = useState<string | null>(null);
  useEffect(() => {
    if (tmDayDeb === tmDay) return;
    const t = setTimeout(() => setTmDayDeb(tmDay), 200);
    return () => clearTimeout(t);
  }, [tmDay, tmDayDeb]);
  // Real-time snapshot fetching, "latest wins": at most ONE request in flight
  // (the endpoint answers in ~10-30 ms from an in-memory index); while it
  // runs, only the latest slider position is remembered and fired next. The
  // per-stat panels therefore track the slider with imperceptible latency,
  // without flooding the server with one request per tick.
  const [snap, setSnap] = useState<Snapshot | null>(null);
  // Engagement id: bumped when the slider leaves live. A snapshot kept from
  // a PREVIOUS engagement must not paint the first tick (it flashed the last
  // selected date on every panel); until this engagement's first snapshot
  // lands, the panels keep the live data already on screen.
  const engageId = useRef(0);
  const wasEngaged = useRef(false);
  if (tmDay != null && !wasEngaged.current) engageId.current++;
  wasEngaged.current = tmDay != null;
  const [snapEng, setSnapEng] = useState(0);
  const inFlight = useRef(false);
  const pendingDay = useRef<string | null>(null);
  useEffect(() => {
    if (tmDay == null) {
      // keep the last snapshot: every consumer is gated on the day anyway, and
      // clearing it made each re-engage flash today's live data until the
      // first fetch of the new day landed
      pendingDay.current = null;
      return;
    }
    const run = (day: string) => {
      inFlight.current = true;
      const eid = engageId.current;
      fetchSnapshot(day, ruleset, pool, keys, scope)
        .then((sn) => {
          inFlight.current = false;
          setSnap(sn);
          setSnapEng(eid);
          if (pendingDay.current && pendingDay.current !== day) {
            const next = pendingDay.current;
            pendingDay.current = null;
            run(next);
          } else {
            pendingDay.current = null;
          }
        })
        .catch(() => {
          inFlight.current = false;
          pendingDay.current = null;
        });
    };
    if (inFlight.current) pendingDay.current = tmDay;
    else run(tmDay);
    // ruleset/pool/keys/scope matter as much as the day: a tab switch must
    // refetch (the dashboard is not remounted on ruleset change)
  }, [tmDay, ruleset, pool, keys.join(","), scope]);

  const points = timeline?.points ?? [];
  const past =
    tmIdx != null && points.length > 1 && tmIdx < points.length - 1 ? points[tmIdx] : null;
  // the snapshot must belong to the CURRENT engagement of the slider
  const snapReady = snap != null && snapEng === engageId.current;
  return {
    points,
    idx: tmIdx,
    setIdx: setTmIdx,
    past,
    dayDebounced: tmDayDeb,
    snapshot: past != null && snapReady ? snap : null,
  };
}
