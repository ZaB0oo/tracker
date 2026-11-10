import { useInfiniteQuery } from "@tanstack/react-query";
import { fetchClears } from "../api/history";
import { displayGrade } from "../lib/format";
import { mapUrl } from "../lib/rulesets";
import { FC_LABELS } from "../types";
import type { OnMapContext } from "../ui/ctxmenu";
import { GradeBadge } from "../ui/GradeBadge";
import { fmtEventTime, fmtInt, HistorySkeleton, PAGE } from "./shared";

/**
 * Column headers. Rendered by the PANEL rather than by the list, so they sit
 * in the same sticky block as the filters above them, two stacked sticky
 * rows would need the second to hardcode the first one's height. Side effect:
 * they now stay visible while a list is loading or empty, which is what a
 * table header does anyway.
 */
export function ClearsHeader() {
  return (
    <div className="hist-header">
      <span className="fr-event-date">Date</span>
      <span className="fr-event-badge">Grade</span>
      <span className="fr-event-map">Map</span>
      <span className="fc">FC</span>
      <span className="fr-event-score">Score</span>
      <span className="fr-event-acc">Acc</span>
    </div>
  );
}

export function ClearsList({ onCtx, ruleset }: { onCtx: OnMapContext; ruleset: number }) {
  const query = useInfiniteQuery({
    queryKey: ["clears", ruleset],
    queryFn: ({ pageParam }) => fetchClears(pageParam, PAGE, undefined, ruleset),
    initialPageParam: 0,
    getNextPageParam: (last, all) => {
      const loaded = all.reduce((n, p) => n + p.rows.length, 0);
      return loaded < last.total ? loaded : undefined;
    },
    refetchInterval: 60_000,
  });
  const rows = query.data?.pages.flatMap((p) => p.rows) ?? [];

  if (query.isLoading) return <HistorySkeleton />;
  if (rows.length === 0)
    return <p className="goal-note">No score in the database yet.</p>;

  return (
    <>
      {rows.map((c, i) => (
        <div
          key={c.id}
          className={`fr-event${i % 2 ? " row-alt" : ""}${(c as { best?: number }).best ? " row-best" : ""}`}
          onDoubleClick={() =>
            window.open(mapUrl(c.beatmap_id, ruleset), "_blank")
          }
          onContextMenu={(e) => onCtx(e, c)}
          title="Double-click: open on osu.ppy.sh · right-click: actions"
        >
          <span className="fr-event-date">{fmtEventTime(c.ended_at)}</span>
          <span className="fr-event-badge">
            <GradeBadge grade={c.rank} width={36} title={displayGrade(c.rank)} />
          </span>
          <span className="fr-event-map">
            {c.artist} – {c.title}{" "}
            <span className="fr-event-diff">[{c.version}]</span>{" "}
            <span className="fr-event-sr">
              {c.star_rating != null ? `${c.star_rating.toFixed(2)}★` : ""}
            </span>
          </span>
          <span className={`fc fc-${c.fc_state}`}>{FC_LABELS[c.fc_state]}</span>
          <span className="fr-event-score">
            {fmtInt(c.classic_total_score ?? c.total_score)}
          </span>
          <span className="fr-event-acc">{(c.accuracy * 100).toFixed(2)}%</span>
        </div>
      ))}
      {query.hasNextPage && (
        <button
          style={{ marginTop: 10 }}
          onClick={() => void query.fetchNextPage()}
          disabled={query.isFetchingNextPage}
        >
          Load more
        </button>
      )}
    </>
  );
}
