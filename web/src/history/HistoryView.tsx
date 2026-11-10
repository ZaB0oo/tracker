import { useState } from "react";
import type { CountryFilter } from "../api/history";
import { firstPlaceLabel, useCountryCode } from "../lib/country";
import { MapModal } from "../maps/MapModal";
import { type CtxMapInfo, ctxMenuStyle, type OnMapContext } from "../ui/ctxmenu";
import { ClearsHeader, ClearsList } from "./ClearsList";
import { CountryList, EventsHeader } from "./CountryList";
import { GlobalList } from "./GlobalList";

export function HistoryView({ ruleset = 0 }: { ruleset?: number }) {
  const country = useCountryCode();
  const [src, setSrc] = useState<"country" | "global">("country");
  const [frFilter, setFrFilter] = useState<"" | CountryFilter>("");
  // the resnipe chip refines "lost": while it is on, Lost stays lit
  const lostScope =
    frFilter === "lost" || frFilter === "resniped" || frFilter === "notresniped";
  // the global list has no resnipes: it keeps the Lost scope, not the refinement
  const globalFilter = lostScope ? "lost" : frFilter;
  const [ctx, setCtx] = useState<{ x: number; y: number; row: CtxMapInfo } | null>(null);
  const [detailId, setDetailId] = useState<number | null>(null);
  const onCtx: OnMapContext = (e, row) => {
    e.preventDefault();
    setCtx({ x: e.clientX, y: e.clientY, row });
  };

  return (
    <div className="dashboard">
      <div className="history-cols">
        <div className="panel history-panel">
          <div className="sticky-head">
            <h3>Clears</h3>
            <ClearsHeader />
          </div>
          <ClearsList onCtx={onCtx} ruleset={ruleset} />
        </div>
        <div className="panel history-panel">
          <div className="sticky-head">
          <div className="hist-col-head">
            <div className="seg">
              <button
                className={src === "country" ? "active" : ""}
                onClick={() => setSrc("country")}
              >
                {firstPlaceLabel(country)}
              </button>
              <button
                className={src === "global" ? "active" : ""}
                onClick={() => {
                  setSrc("global");
                  // the resnipe refinement only exists on the country side
                  if (lostScope) setFrFilter("lost");
                }}
              >
                Global tops
              </button>
            </div>
            <div className="seg">
              <button className={frFilter === "" ? "active" : ""} onClick={() => setFrFilter("")}>
                All
              </button>
              <button className={frFilter === "gained" ? "active" : ""} onClick={() => setFrFilter("gained")}>
                Gained
              </button>
              <button className={lostScope ? "active" : ""} onClick={() => setFrFilter("lost")}>
                Lost
              </button>
            </div>
            {src === "country" && (
              // Same cycling chip as the Maps tab's country #1 filter: off,
              // on, then the SAME label struck through in red for "not", so
              // it never changes width. It refines Lost, so it selects it.
              <button
                className={`chip${frFilter === "resniped" ? " on" : ""}${
                  frFilter === "notresniped" ? " chip-not" : ""
                }`}
                title="Cycle: every loss, losses you took back, losses not taken back yet"
                onClick={() =>
                  setFrFilter(
                    frFilter === "resniped"
                      ? "notresniped"
                      : frFilter === "notresniped"
                        ? "lost"
                        : "resniped"
                  )
                }
              >
                Resniped
              </button>
            )}
          </div>
            <EventsHeader by={src === "country" ? "Sniped by" : "Rank"} />
          </div>
          {src === "country" ? (
            <CountryList filter={frFilter} onCtx={onCtx} ruleset={ruleset} />
          ) : (
            <GlobalList filter={globalFilter} onCtx={onCtx} ruleset={ruleset} />
          )}
        </div>
      </div>
      {ctx && (
        <>
          <div
            className="ctx-overlay"
            onClick={() => setCtx(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setCtx(null);
            }}
          />
          <div className="ctx-menu" style={ctxMenuStyle(ctx.x, ctx.y)}>
            <div className="ctx-title">
              {ctx.row.artist} – {ctx.row.title} [{ctx.row.version}]
            </div>
            <button
              onClick={() => {
                setDetailId(ctx.row.beatmap_id);
                setCtx(null);
              }}
            >
              Map details
            </button>
            <button
              onClick={() => {
                window.open(`https://osu.ppy.sh/b/${ctx.row.beatmap_id}`, "_blank");
                setCtx(null);
              }}
            >
              Open on osu.ppy.sh
            </button>
            <button
              onClick={() => {
                window.location.href = `osu://b/${ctx.row.beatmap_id}`;
                setCtx(null);
              }}
            >
              Open in osu! (osu!direct)
            </button>
            <button
              onClick={() => {
                void navigator.clipboard.writeText(String(ctx.row.beatmap_id));
                setCtx(null);
              }}
            >
              Copy beatmap id
            </button>
            <button
              onClick={() => {
                void navigator.clipboard.writeText(
                  `${ctx.row.artist} - ${ctx.row.title} [${ctx.row.version}]`
                );
                setCtx(null);
              }}
            >
              Copy « artist - title [diff] »
            </button>
          </div>
        </>
      )}
      {detailId != null && (
        <MapModal beatmapId={detailId} ruleset={ruleset} onClose={() => setDetailId(null)} />
      )}
    </div>
  );
}
