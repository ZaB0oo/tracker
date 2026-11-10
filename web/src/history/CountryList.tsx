import { useInfiniteQuery } from "@tanstack/react-query";
import { type CountryFilter, fetchCountryHistory } from "../api/history";
import { mapUrl } from "../lib/rulesets";
import type { OnMapContext } from "../ui/ctxmenu";
import { fmtEventTime, HistorySkeleton, PAGE } from "./shared";

export function EventsHeader({ by }: { by: string }) {
  return (
    <div className="hist-header">
      <span className="fr-event-date">Date</span>
      <span className="fr-event-badge">Event</span>
      <span className="fr-event-map">Map</span>
      <span className="fr-event-by">{by}</span>
    </div>
  );
}

export function CountryList({
  filter,
  onCtx,
  ruleset,
}: {
  filter: "" | CountryFilter;
  onCtx: OnMapContext;
  ruleset: number;
}) {
  const query = useInfiniteQuery({
    queryKey: ["country-history", filter, ruleset],
    queryFn: ({ pageParam }) =>
      fetchCountryHistory(pageParam, PAGE, filter || undefined, ruleset),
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
        No event yet. Transitions are logged as checks happen (new score →
        immediate check, held #1s → daily re-check). The initial sweep sets the
        state without filling the history.
      </p>
    );

  return (
    <>
      {rows.map((e, i) => (
        <div
          key={e.id}
          className={`fr-event fr-event-${e.event}${i % 2 ? " row-alt" : ""}`}
          onDoubleClick={() =>
            window.open(mapUrl(e.beatmap_id, ruleset), "_blank")
          }
          onContextMenu={(ev) => onCtx(ev, e)}
          title="Double-click: open on osu.ppy.sh · right-click: actions"
        >
          <span
            className="fr-event-date"
            title={`Detected on ${fmtEventTime(e.at)}${e.score_at ? ` · score set on ${fmtEventTime(e.score_at)}` : ""}`}
          >
            {fmtEventTime(e.score_at ?? e.at)}
          </span>
          <span className={`fr-event-badge ${e.event}`}>
            {e.event === "gained" ? "GAINED" : "LOST"}
          </span>
          <span className="fr-event-map">
            {e.artist} – {e.title}{" "}
            <span className="fr-event-diff">[{e.version}]</span>{" "}
            <span className="fr-event-sr">
              {e.star_rating != null ? `${e.star_rating.toFixed(2)}★` : ""}
            </span>
          </span>
          <span className="fr-event-by">
            {e.event === "lost"
              ? e.by_user_id
                ? (
                    <a
                      href={`https://osu.ppy.sh/users/${e.by_user_id}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {e.by_username ?? `user ${e.by_user_id}`}
                    </a>
                  )
                : e.by_username ?? "?"
              : ""}
            {e.event === "lost" && e.resniped_at && (
              <span className="fr-resniped" title={`#1 taken back on ${fmtEventTime(e.resniped_at)}`}>
                {" "}· resniped
              </span>
            )}
          </span>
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
