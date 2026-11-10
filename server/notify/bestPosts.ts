/**
 * "New best" posts. Only the polling path emits them (the score import never
 * notifies), batched per poll, with honors edited in when a leaderboard
 * check lands after the post.
 */
import { getDb } from "../db/db.js";
import { type ModRef, srMods, srModsKey } from "../logic/score.js";
import { localPp, localStarRating, perfHits } from "../osu/difficulty.js";
import { getStoredCountryCode } from "../osu/profile.js";
import {
  type Embed,
  enqueue,
  hasAllHonors,
  honorWatch,
  logError,
  type SentBestMessage,
  sleep,
} from "./delivery.js";
import {
  coverUrl,
  displayGrade,
  type MapRow,
  mapRow,
  mapUrl,
  PINK,
  profileAuthor,
} from "./embeds.js";
import { renderTemplate } from "./template.js";
import { getDiscordTemplate, hasKindTarget, migrateGlobalToggles } from "./webhooks.js";

/**
 * Called by the daemon after every country/global state write: if the map's
 * best was recently notified WITHOUT one of the honors it now holds, rebuild
 * that embed and edit the webhook message. Cheap no-op for unwatched maps.
 */
export function updateBestHonors(beatmapId: number, ruleset: number): void {
  const key = `${ruleset}:${beatmapId}`;
  const w = honorWatch.get(key);
  if (!w) return;
  try {
    // The watched message must still be the map's CURRENT best. Right after
    // an improvement on the same map, the new score's country/global check
    // runs BEFORE its own message is posted (posting is what supersedes the
    // watch), so the honor it discovers would be edited into the OLD post,
    // a score that never held it (seen live: "#1 FR" edited into the
    // pre-snipe score, one minute before the actual snipe). The honor
    // belongs to the new best's own message: drop the stale watch instead.
    const cur = getDb()
      .prepare(
        `SELECT s.total_score AS std FROM beatmap_user u
         JOIN scores s ON s.id = u.best_lazer_score_id
         WHERE u.beatmap_id = ? AND u.ruleset = ?`
      )
      .get(beatmapId, ruleset) as { std: number } | undefined;
    if (cur && w.event.scoreStd != null && cur.std !== w.event.scoreStd) {
      honorWatch.delete(key);
      return;
    }
    const row = getDb()
      .prepare(
        "SELECT global_rank, country_first FROM beatmap_user WHERE beatmap_id = ? AND ruleset = ?"
      )
      .get(beatmapId, ruleset) as
      | { global_rank: number | null; country_first: number }
      | undefined;
    if (!row) return;
    const gainedCountry = row.country_first === 1 && w.event.countryFirst !== true;
    const gainedGlobal =
      row.global_rank != null &&
      row.global_rank <= 100 &&
      !(w.event.globalRank != null && w.event.globalRank <= 100);
    if (!gainedCountry && !gainedGlobal) return;
    if (gainedCountry) w.event.countryFirst = true;
    if (gainedGlobal) w.event.globalRank = row.global_rank;
    w.msg.embeds[w.idx] = bestEmbed(w.event, w.author);
    if (hasAllHonors(w.event)) honorWatch.delete(key);
    void editWebhookMessage(w.msg);
  } catch (e) {
    logError(e, "discord honors edit");
  }
}

async function editWebhookMessage(msg: SentBestMessage): Promise<void> {
  for (const t of msg.targets) {
    for (let attempts = 1; ; attempts++) {
      try {
        const res = await fetch(`${t.url}/messages/${t.messageId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ embeds: msg.embeds }),
          signal: AbortSignal.timeout(30_000),
        });
        if (res.status === 429) {
          if (attempts >= 6) {
            logError("HTTP 429 (gave up)", "discord honors edit");
            break;
          }
          const body = (await res.json().catch(() => null)) as
            | { retry_after?: number }
            | null;
          await sleep(Math.min((body?.retry_after ?? 2) * 1000, 30_000));
          continue;
        }
        if (!res.ok) logError(`HTTP ${res.status}`, "discord honors edit");
        break;
      } catch (e) {
        if (attempts >= 3) {
          logError(e, "discord honors edit");
          break;
        }
        await sleep(2000);
      }
    }
  }
}

interface ParsedMods {
  label: string; // "+HDDT (1.5x)" or ""
  rate: number;
  hr: boolean;
  ez: boolean;
}

/** lazer mods JSON ([{acronym, settings?}]) → display label + difficulty factors. */
function parseMods(json: string): ParsedMods {
  let rate = 1;
  let hr = false;
  let ez = false;
  const acronyms: string[] = [];
  try {
    const arr = JSON.parse(json) as {
      acronym?: string;
      settings?: { speed_change?: number };
    }[];
    for (const m of arr) {
      const a = m.acronym ?? "";
      if (!a || a === "CL") continue; // classic marker on stable scores: noise
      acronyms.push(a);
      if (a === "DT" || a === "NC") rate = m.settings?.speed_change ?? 1.5;
      if (a === "HT" || a === "DC") rate = m.settings?.speed_change ?? 0.75;
      if (a === "HR") hr = true;
      if (a === "EZ") ez = true;
    }
  } catch {
    // ignore, nomod display
  }
  const rateTxt = rate !== 1 ? ` (${+rate.toFixed(2)}x)` : "";
  return {
    label: acronyms.length > 0 ? `+${acronyms.join("")}${rateTxt}` : "",
    rate,
    hr,
    ez,
  };
}

const clamp10 = (v: number) => Math.min(Math.max(v, 0), 10);

const round1 = (v: number) => Math.round(v * 10) / 10;

/** each map stat adjusted for HR/EZ and the play rate, formatted ("" = unknown) */
function adjustedParts(m: MapRow, mods: ParsedMods) {
  const mul = mods.hr ? 1.4 : mods.ez ? 0.5 : 1;
  const csMul = mods.hr ? 1.3 : mods.ez ? 0.5 : 1;
  const p = { len: "", bpm: "", cs: "", ar: "", od: "", hp: "" };

  if (m.total_length != null && m.total_length > 0) {
    const len = Math.round(m.total_length / mods.rate);
    p.len = `${Math.floor(len / 60)}:${String(len % 60).padStart(2, "0")}`;
  }
  if (m.bpm != null && m.bpm > 0) p.bpm = `${round1(m.bpm * mods.rate)} BPM`;
  if (m.cs != null) p.cs = `CS ${Math.min(m.cs * csMul, 10).toFixed(2)}`;
  if (m.ar != null) {
    // AR -> preempt ms, apply rate, back to AR (can exceed 10 with DT)
    const base = clamp10(m.ar * mul);
    const ms = base < 5 ? 1200 + 600 * ((5 - base) / 5) : 1200 - 750 * ((base - 5) / 5);
    const adj = ms / mods.rate;
    const ar = adj > 1200 ? 5 - (adj - 1200) / 120 : 5 + (1200 - adj) / 150;
    p.ar = `AR ${ar.toFixed(2)}`;
  }
  if (m.od != null) {
    // OD -> hit window ms (300), apply rate, back to OD
    const base = clamp10(m.od * mul);
    const ms = (80 - 6 * base) / mods.rate;
    p.od = `OD ${((80 - ms) / 6).toFixed(2)}`;
  }
  if (m.hp != null) p.hp = `HP ${clamp10(m.hp * mul).toFixed(2)}`;
  return p;
}

/** CS/AR/OD/HP · BPM · length, adjusted for HR/EZ and the play rate. */
function adjustedStats(m: MapRow, mods: ParsedMods): string {
  const p = adjustedParts(m, mods);
  return [p.len, p.bpm, p.cs, p.ar, p.od, p.hp].filter(Boolean).join(" · ");
}

/** lazer statistics JSON → individual hit counts */
function hitStats(
  json: string
): { great: number; ok: number; meh: number; miss: number } | null {
  try {
    const s = JSON.parse(json) as {
      great?: number;
      ok?: number;
      meh?: number;
      miss?: number;
    };
    return {
      great: s.great ?? 0,
      ok: s.ok ?? 0,
      meh: s.meh ?? 0,
      miss: s.miss ?? 0,
    };
  } catch {
    return null;
  }
}

/** lazer statistics JSON → "{300/100/50/miss}" */
function hitCounts(json: string): string | null {
  const s = hitStats(json);
  return s ? `{${s.great}/${s.ok}/${s.meh}/${s.miss}}` : null;
}

export interface BestEvent {
  beatmapId: number;
  ruleset: number;
  firstClear: boolean;
  grade: string;
  accuracy: number; // 0..1
  fcState: number; // 0 PFC, 1 FC, 2+ non-FC
  score: number;
  /** lazer standardised score (total_score), {score} being classic */
  scoreStd?: number | null;
  combo: number;
  pp: number | null;
  /** locally estimated pp when the API left pp NULL (filled at notify time) */
  ppLocal?: number | null;
  endedAt: string; // ISO date of the play
  modsJson: string; // raw score mods JSON
  statisticsJson: string; // raw score statistics JSON
  /** SR with the play's mods (API attributes), null -> fall back to nomod SR */
  moddedSr: number | null;
  /** my global leaderboard position on the map, shown when <= 100 */
  globalRank: number | null;
  /** the score was country #1 at submit time (no snipe tracking here) */
  countryFirst?: boolean;
  /** previous country #1 holder displaced by this score */
  snipedUsername?: string | null;
}

/** everything a template can print about one best (formatted, "" = absent) */
/** "#1 FR" when the connected account's country is known */
function countryFirstLabel(): string {
  const cc = getStoredCountryCode();
  return cc ? `#1 ${cc}` : "country #1";
}

export function templateVars(e: BestEvent, m: MapRow | undefined): Record<string, string> {
  const mods = parseMods(e.modsJson);
  const sr = e.moddedSr ?? m?.star_rating ?? null;
  const when = Math.floor(Date.parse(e.endedAt) / 1000);
  const stats = m ? adjustedParts(m, mods) : null;
  const hs = hitStats(e.statisticsJson);
  const vars: Record<string, string> = {
    new: e.firstClear ? "🆕" : "📈",
    artist: m?.artist ?? "",
    title: m?.title ?? `beatmap ${e.beatmapId}`,
    diff: m?.version ?? "",
    mapper: m?.creator ?? "",
    sr: sr != null ? `${sr.toFixed(2)}★` : "",
    srb: sr != null ? `[${sr.toFixed(2)}★]` : "",
    grade: displayGrade(e.grade),
    mods: mods.label,
    rate: mods.rate !== 1 ? `${+mods.rate.toFixed(2)}x` : "",
    score: e.score.toLocaleString("en-US"),
    scorestd: e.scoreStd != null ? e.scoreStd.toLocaleString("en-US") : "",
    acc: `${(e.accuracy * 100).toFixed(2)}%`,
    fc: e.fcState === 0 ? "PFC" : e.fcState === 1 ? "FC" : "",
    when: Number.isFinite(when) ? `<t:${when}:R>` : "",
    date: e.endedAt.slice(0, 10),
    combo: `${e.combo}x`,
    maxcombo:
      m?.max_combo != null && m.max_combo > 0 ? `/${m.max_combo}x` : "",
    hits: hitCounts(e.statisticsJson) ?? "",
    h300: hs ? String(hs.great) : "",
    h100: hs ? String(hs.ok) : "",
    h50: hs ? String(hs.meh) : "",
    hmiss: hs ? String(hs.miss) : "",
    pp:
      e.pp != null
        ? `${e.pp.toFixed(2)}pp`
        : e.ppLocal != null
          ? `~${e.ppLocal.toFixed(2)}pp`
          : "",
    bpm: stats?.bpm ?? "",
    len: stats?.len ?? "",
    cs: stats?.cs ?? "",
    ar: stats?.ar ?? "",
    od: stats?.od ?? "",
    hp: stats?.hp ?? "",
    mapstats: m ? adjustedStats(m, mods) : "",
    globaltop:
      e.globalRank != null && e.globalRank <= 100
        ? `🌍 **Global Top #${e.globalRank}**`
        : "",
    // "#1 FR" with the connected account's country code (same label as the
    // tables), generic "country #1" when no profile is stored yet
    country1: e.countryFirst
      ? `🥇 **${countryFirstLabel()}**${e.snipedUsername ? ` (sniped **${e.snipedUsername}**)` : ""}`
      : "",
  };
  vars.honors = [vars.globaltop, vars.country1].filter(Boolean).join(" · ");
  return vars;
}

export function bestEmbed(e: BestEvent, author: Embed["author"] | undefined): Embed {
  const m = mapRow(e.beatmapId);
  const t = getDiscordTemplate();
  const vars = templateVars(e, m);
  const embed: Embed = {
    title: renderTemplate(t.title, vars).slice(0, 256),
    url: mapUrl(e.beatmapId),
    description: renderTemplate(t.body, vars).slice(0, 4000),
    color: PINK,
    ...(t.author ? { author } : {}),
  };
  if (m && t.cover) embed.image = { url: coverUrl(m.beatmapset_id) };
  if (m && t.footer) {
    const ranked = m.ranked_date ? ` • Ranked ${m.ranked_date.slice(0, 10)}` : "";
    embed.footer = { text: `Mapset by ${m.creator}${ranked}` };
  }
  return embed;
}

/** automation mods never earn pp, estimated or not */
const AUTOMATION = new Set(["RX", "AP", "AT", "CN"]);

/**
 * Local pp for a best the API left at NULL (unranked mod combo), display
 * only. A missing .osu file is downloaded (one map per score, serialized,
 * and it lands in the shared cache for the backfill); rosu then computes in
 * a few tens of ms. Anything unavailable just omits the figure.
 */
async function tryLocalPp(e: BestEvent): Promise<number | null> {
  try {
    const m = mapRow(e.beatmapId);
    if (!m || (m.status !== 1 && m.status !== 2)) return null;
    let mods: ModRef[] = [];
    try {
      mods = (JSON.parse(e.modsJson) as ModRef[]) ?? [];
    } catch {
      // unreadable mods: treated as nomod
    }
    if (mods.some((x) => AUTOMATION.has(x?.acronym))) return null;
    if (perfHits(e.ruleset, e.statisticsJson) == null) return null;
    return await localPp(e.beatmapId, mods, e.ruleset, {
      statistics: e.statisticsJson,
      accuracy: e.accuracy,
      maxCombo: e.combo,
    });
  } catch {
    return null;
  }
}

/**
 * The star rating OF THE MODS PLAYED when the event arrived without one,
 * showing the nomod rating on a DT play reads plain wrong. Downloads the
 * map file if needed (like the pp estimate) and feeds the shared modded-SR
 * cache, so the table and records benefit from the computation too.
 */
async function tryLocalSr(e: BestEvent): Promise<number | null> {
  try {
    const played = srMods(e.modsJson);
    if (played.length === 0) return null; // nomod: the map rating IS right
    const sr = await localStarRating(e.beatmapId, played, e.ruleset);
    if (sr != null)
      getDb()
        .prepare(
          "INSERT OR REPLACE INTO modded_sr (beatmap_id, ruleset, mods, star_rating) VALUES (?, ?, ?, ?)"
        )
        .run(e.beatmapId, e.ruleset, srModsKey(played), sr);
    return sr;
  } catch {
    return null;
  }
}

/** the missing figures a notification can compute for free (cached files) */
export async function fillComputed(e: BestEvent): Promise<void> {
  if (e.pp == null) e.ppLocal = await tryLocalPp(e);
  if (e.moddedSr == null) e.moddedSr = await tryLocalSr(e);
}

/** One message per poll tick (5 embeds max each, Discord allows 10). */
export function notifyBests(events: BestEvent[]): void {
  migrateGlobalToggles();
  if (events.length === 0 || !hasKindTarget("best")) return;
  void notifyBestsAsync(events);
}

async function notifyBestsAsync(events: BestEvent[]): Promise<void> {
  // fill what the API left out (cheap, cached files only): local pp for
  // unranked mod combos, the modded star rating on a cache miss
  for (const e of events) await fillComputed(e);
  const author = profileAuthor();
  const clears = events.filter((e) => e.firstClear).length;
  const improved = events.length - clears;
  const summary = [
    clears > 0 ? `${clears} new clear${clears > 1 ? "s" : ""}` : "",
    improved > 0 ? `${improved} improved best${improved > 1 ? "s" : ""}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const CHUNK = 5;
  for (let i = 0; i < events.length; i += CHUNK) {
    const slice = events.slice(i, i + CHUNK);
    enqueue({
      kind: "best",
      content: events.length > 1 && i === 0 ? `**${summary}**` : undefined,
      embeds: slice.map((e) => bestEmbed(e, author)),
      // remembered for the late honors edit (deferred leaderboard confirms)
      meta: { events: slice, author },
    });
  }
}
