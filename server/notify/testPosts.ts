/** The test buttons of the settings: a sample best, its preview, a plain test message. */
import { getDb } from "../db/db.js";
import { srMods, srModsKey } from "../logic/score.js";
import { bestEmbed, type BestEvent, fillComputed, templateVars } from "./bestPosts.js";
import { enqueue } from "./delivery.js";
import { coverUrl, mapRow, PINK, profileAuthor } from "./embeds.js";
import { cooldownLeft, liftCooldown, PROGRESS_COOLDOWN_MS, stampCooldown } from "./metricPosts.js";
import { getWebhookUrls, hasKindTarget, migrateGlobalToggles } from "./webhooks.js";

/**
 * "Post a random best" button in the settings: a REAL best sampled from the
 * database, sent through the exact same embed pipeline as a live poll
 * notification (modded SR from cache, local pp estimate when official pp is
 * missing, top/country honors), the fastest way to see the actual render.
 */
/** a random REAL best from the database, ready for the embed pipeline.
 * honors = only bests that are country #1 or global top 100 (falls back to
 * any best when there is none, so the button always shows something). */
function sampleBestEvent(ruleset: number, honors = false): BestEvent | null {
  const db = getDb();
  const s = db
    .prepare(
      `SELECT s.beatmap_id, s.rank, s.accuracy, s.fc_state,
         COALESCE(s.classic_total_score, s.total_score) AS score,
         s.total_score AS score_std,
         s.max_combo AS combo, s.pp, s.mods, s.statistics, s.ended_at,
         u.global_rank, u.country_first,
         (SELECT COUNT(*) FROM scores s2
           WHERE s2.beatmap_id = s.beatmap_id AND s2.ruleset = s.ruleset
             AND s2.passed = 1) AS n
       FROM beatmap_user u
       JOIN scores s ON s.id = u.best_lazer_score_id
       WHERE u.ruleset = ?${
         honors
           ? " AND (u.country_first = 1 OR (u.global_rank IS NOT NULL AND u.global_rank <= 100))"
           : ""
       } ORDER BY RANDOM() LIMIT 1`
    )
    .get(ruleset) as
    | {
        beatmap_id: number;
        rank: string;
        accuracy: number;
        fc_state: number;
        score: number;
        score_std: number | null;
        combo: number;
        pp: number | null;
        mods: string;
        statistics: string;
        ended_at: string;
        global_rank: number | null;
        country_first: number;
        n: number;
      }
    | undefined;
  if (!s) return honors ? sampleBestEvent(ruleset) : null;
  let moddedSr: number | null = null;
  const played = srMods(s.mods);
  if (played.length > 0) {
    const hit = db
      .prepare(
        "SELECT star_rating FROM modded_sr WHERE beatmap_id = ? AND ruleset = ? AND mods = ?"
      )
      .get(s.beatmap_id, ruleset, srModsKey(played)) as
      | { star_rating: number | null }
      | undefined;
    moddedSr = hit?.star_rating ?? null;
  }
  return {
    beatmapId: s.beatmap_id,
    ruleset,
    firstClear: s.n === 1,
    grade: s.rank,
    accuracy: s.accuracy,
    fcState: s.fc_state,
    score: s.score,
    scoreStd: s.score_std,
    combo: s.combo,
    pp: s.pp,
    endedAt: s.ended_at,
    modsJson: s.mods,
    statisticsJson: s.statistics,
    moddedSr,
    globalRank: s.global_rank,
    countryFirst: s.country_first === 1,
  };
}

export async function sendTestBest(ruleset: number): Promise<string | null> {
  migrateGlobalToggles();
  if (getWebhookUrls().length === 0) return "no webhook URL configured";
  if (!hasKindTarget("best")) return "no webhook receives best notifications (see the Bests column)";
  const wait = cooldownLeft("discord_test_best_at", PROGRESS_COOLDOWN_MS);
  if (wait) return wait;
  // claim the slot BEFORE any await: two quick clicks both passed the check
  // during fillComputed and posted twice
  stampCooldown("discord_test_best_at");
  const e = sampleBestEvent(ruleset);
  if (!e) {
    liftCooldown("discord_test_best_at");
    return "no best score to sample yet";
  }
  await fillComputed(e);
  enqueue({
    kind: "best",
    content: "**Test**, display a random best",
    embeds: [bestEmbed(e, profileAuthor())],
  });
  return null;
}

/**
 * A random best rendered into template variables + embed chrome, for the
 * visual editor: the client renders the template locally against these and
 * shows a pixel-faithful Discord preview without posting anything.
 */
export async function sampleBestPreview(
  ruleset: number,
  honors = false
): Promise<{
  vars: Record<string, string>;
  cover: string | null;
  footer: string | null;
  author: { name: string; icon_url?: string } | null;
} | null> {
  const e = sampleBestEvent(ruleset, honors);
  if (!e) return null;
  await fillComputed(e);
  const m = mapRow(e.beatmapId);
  const a = profileAuthor();
  return {
    vars: templateVars(e, m),
    cover: m ? coverUrl(m.beatmapset_id) : null,
    footer: m
      ? `Mapset by ${m.creator}${m.ranked_date ? ` • Ranked ${m.ranked_date.slice(0, 10)}` : ""}`
      : null,
    author: a ? { name: a.name, icon_url: a.icon_url } : null,
  };
}

/** "Send a test message" button in the settings. */
export async function sendTest(): Promise<string | null> {
  const urls = getWebhookUrls();
  if (urls.length === 0) return "no webhook URL configured";
  const wait = cooldownLeft("discord_test_at", PROGRESS_COOLDOWN_MS);
  if (wait) return wait;
  // claim the slot BEFORE the await (double-click posted twice); a failed
  // send gives it back so a corrected URL can be retested right away
  stampCooldown("discord_test_at");
  let firstErr: string | null = null;
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({
          embeds: [
            {
              title: "osu! completionist tracker",
              description: "Test notification: webhook configured correctly ✅",
              color: PINK,
              author: profileAuthor(),
            },
          ],
        }),
      });
      if (!res.ok) firstErr ??= `Discord answered HTTP ${res.status}`;
    } catch (e) {
      firstErr ??= String(e);
    }
  }
  if (firstErr) {
    liftCooldown("discord_test_at");
    return firstErr;
  }
  return null;
}
