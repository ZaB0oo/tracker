import { useInfiniteQuery } from "@tanstack/react-query";
import { fetchGlobalHistory } from "../api/history";
import { fmtNum } from "../lib/format";
import { mapUrl } from "../lib/rulesets";
import type { OnMapContext } from "../ui/ctxmenu";
import { fmtEventTime, HistorySkeleton, PAGE } from "./shared";

/** Global tops tier transitions (top 1/8/15/25/50/100). */
export function GlobalList({
  filter,
  onCtx,
  ruleset,
}: {
  filter: "" | "gained" | "lost";
  onCtx: OnMapContext;
  ruleset: number;
}) {
  const query = useInfiniteQuery({
    queryKey: ["global-history", filter, ruleset],
    queryFn: ({ pageParam }) =>
      fetchGlobalHistory(pageParam, PAGE, filter || undefined, ruleset),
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
    return (
      <p className="goal-note">
        No event yet. Tier changes (top 1/8/15/25/50/100) are logged as position
        checks happen (new best → immediate check, held top-100s → periodic
        re-check). The initial sweep sets the state without filling the history.
      </p>
    );

  const tierOf = (r: number | null) =>
    r == null ? null : [1, 8, 15, 25, 50, 100].find((t) => r <= t) ?? null;

  return (
    <>
      {rows.map((e, i) => {
        const gained =
          e.new_rank != null && (e.old_rank == null || e.new_rank < e.old_rank);
        const tier = tierOf(gained ? e.new_rank : e.old_rank);
        return (
          <div
            key={e.id}
            className={`fr-event fr-event-${gained ? "gained" : "lost"}${i % 2 ? " row-alt" : ""}`}
            onDoubleClick={() =>
              window.open(mapUrl(e.beatmap_id, ruleset), "_blank")
            }
            onContextMenu={(ev) => onCtx(ev, e)}
            title="Double-click: open on osu.ppy.sh · right-click: actions"
          >
            <span className="fr-event-date">{fmtEventTime(e.at)}</span>
            <span className={`fr-event-badge ${gained ? "gained" : "lost"}`}>
              {gained
                ? // "TOP 1", not "#1": this is the GLOBAL leaderboard history
                  `TOP ${tier}`
                : tier != null
                  ? `OUT TOP ${tier}`
                  : "LOST"}
            </span>
            <span className="fr-event-map">
              {e.artist} – {e.title}{" "}
              <span className="fr-event-diff">[{e.version}]</span>{" "}
              <span className="fr-event-sr">
                {e.star_rating != null ? `${e.star_rating.toFixed(2)}★` : ""}
              </span>
            </span>
            <span className="fr-event-by">
              {e.old_rank == null
                ? e.new_rank != null
                  ? `#${fmtNum(e.new_rank)}`
                  : "-"
                : `#${fmtNum(e.old_rank)} → ${e.new_rank != null ? `#${fmtNum(e.new_rank)}` : "-"}`}
            </span>
          </div>
        );
      })}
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
