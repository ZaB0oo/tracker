/** What every embed needs: the map row, its links, the author line. */
import { config } from "../config.js";
import { getDb } from "../db/db.js";
import { getStoredProfile } from "../osu/profile.js";
import type { Embed } from "./delivery.js";

export const PINK = 0xff66aa;

export interface MapRow {
  artist: string;
  title: string;
  version: string;
  star_rating: number | null;
  beatmapset_id: number;
  creator: string;
  ranked_date: string | null;
  status: number;
  bpm: number | null;
  cs: number | null;
  ar: number | null;
  od: number | null;
  hp: number | null;
  total_length: number | null;
  max_combo: number | null;
}

export function mapRow(beatmapId: number): MapRow | undefined {
  return getDb()
    .prepare(
      `SELECT st.artist, st.title, b.version, b.star_rating, b.beatmapset_id,
              st.creator, st.ranked_date, b.status, b.bpm, b.cs, b.ar, b.od, b.hp,
              b.total_length, b.max_combo
       FROM beatmaps b JOIN beatmapsets st ON st.id = b.beatmapset_id
       WHERE b.id = ?`
    )
    .get(beatmapId) as MapRow | undefined;
}

export const mapUrl = (beatmapId: number) => `https://osu.ppy.sh/beatmaps/${beatmapId}`;

export const coverUrl = (setId: number) =>
  `https://assets.ppy.sh/beatmaps/${setId}/covers/cover.jpg`;

export const displayGrade = (g: string) => (g === "XH" ? "SSH" : g === "X" ? "SS" : g);

/** author line from the connected profile (best effort, no API call). */
export function profileAuthor(): Embed["author"] | undefined {
  try {
    const p = getStoredProfile();
    if (!p?.username) return undefined;
    const bits = [p.username];
    if (p.stats?.pp) bits.push(`${Math.round(p.stats.pp).toLocaleString("en-US")}pp`);
    const ranks = [
      p.stats?.global_rank != null ? `#${p.stats.global_rank.toLocaleString("en-US")}` : "",
      p.stats?.country_rank != null ? `${p.country_code ?? ""}${p.stats.country_rank}` : "",
    ].filter(Boolean);
    if (ranks.length) bits.push(`(${ranks.join(" ")})`);
    return {
      name: bits.join(" · "),
      icon_url: p.avatar_url || undefined,
      url: `https://osu.ppy.sh/users/${config.osuUserId}`,
    };
  } catch {
    return undefined;
  }
}
