import { fmtDateTime, fmtNum } from "../lib/format";

/** Shared placeholder: the three history tabs page over big tables. */
export function HistorySkeleton() {
  return (
    <div className="hist-skeleton">
      {[...Array(10)].map((_, i) => (
        <div key={i} className="skeleton skeleton-row" />
      ))}
    </div>
  );
}

export const PAGE = 100;

/** Map identity carried by every history row (context menu / details). */
/** "YYYY-MM-DD HH:MM:SS" (UTC SQLite) or ISO -> readable local time */
export const fmtEventTime = (at: string) => {
  const iso = at.includes("T") ? at : at.replace(" ", "T") + "Z";
  return fmtDateTime(iso);
};

export const fmtInt = (n: number | null | undefined) => (n == null ? "-" : fmtNum(n));
