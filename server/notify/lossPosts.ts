/** "Country #1 lost" and "global top lost" posts, sent where the event is recorded. */
import { shortModeName } from "../logic/rulesets.js";
import { getStoredCountryCode } from "../osu/profile.js";
import { enqueue, logError } from "./delivery.js";
import { coverUrl, mapRow, mapUrl } from "./embeds.js";
import { getDiscordTemplate, hasKindTarget, migrateGlobalToggles } from "./webhooks.js";

const SNIPE_RED = 0xf25c5c;

const TOPLOSS_ORANGE = 0xf2a13c;

/** same tiers as the daemon's global tracking (top 1/8/15/25/50/100) */
const LOSS_TIERS = [1, 8, 15, 25, 50, 100];

const lossTier = (rank: number | null): number | null => {
  if (rank == null) return null;
  for (const t of LOSS_TIERS) if (rank <= t) return t;
  return null;
};

/** " · taiko" suffix so a convert's loss reads unambiguously */
const modeSuffix = (ruleset: number): string =>
  ruleset === 0 ? "" : ` · ${shortModeName(ruleset)}`;

/**
 * A held country #1 was sniped. Called by the daemon exactly where the
 * "lost" country_event is recorded, so the posts mirror the history 1:1.
 * Only webhooks with the "Country #1 lost" column checked receive it.
 */
export function notifyCountryFirstLost(
  beatmapId: number,
  ruleset: number,
  byUsername: string | null
): void {
  try {
    migrateGlobalToggles();
    if (!hasKindTarget("snipe")) return;
    const m = mapRow(beatmapId);
    if (!m) return;
    const cc = getStoredCountryCode();
    const t = getDiscordTemplate();
    enqueue({
      kind: "snipe",
      embeds: [
        {
          title: `Country #1 lost${cc ? ` (${cc})` : ""}: ${m.artist} - ${m.title} [${m.version}]`,
          description:
            (byUsername ? `Sniped by **${byUsername}**` : "No longer the country #1") +
            modeSuffix(ruleset),
          color: SNIPE_RED,
          url: mapUrl(beatmapId),
          ...(t.cover ? { image: { url: coverUrl(m.beatmapset_id) } } : {}),
        },
      ],
    });
  } catch (e) {
    logError(e, `country-loss notify map ${beatmapId}`);
  }
}

/**
 * A held global top-100 position dropped a tier (or left the top 100).
 * Called by the daemon exactly where the global_event is recorded.
 * Only webhooks with the "Global top lost" column checked receive it.
 */
export function notifyGlobalTopLost(
  beatmapId: number,
  ruleset: number,
  oldRank: number | null,
  newRank: number | null
): void {
  try {
    migrateGlobalToggles();
    if (!hasKindTarget("toploss")) return;
    const oldTier = lossTier(oldRank);
    // only losses: a tier change upward is a gain, not this notification's job
    if (oldTier == null) return;
    const newTier = lossTier(newRank);
    if (newTier != null && newTier <= oldTier) return;
    const m = mapRow(beatmapId);
    if (!m) return;
    const t = getDiscordTemplate();
    const tierTxt = (tier: number | null, rank: number | null) =>
      tier == null ? "outside top 100" : `top ${tier}${rank != null ? ` (#${rank})` : ""}`;
    enqueue({
      kind: "toploss",
      embeds: [
        {
          title: `Global top lost: ${m.artist} - ${m.title} [${m.version}]`,
          description: `${tierTxt(oldTier, oldRank)} → ${tierTxt(newTier, newRank)}${modeSuffix(ruleset)}`,
          color: TOPLOSS_ORANGE,
          url: mapUrl(beatmapId),
          ...(t.cover ? { image: { url: coverUrl(m.beatmapset_id) } } : {}),
        },
      ],
    });
  } catch (e) {
    logError(e, `global-loss notify map ${beatmapId}`);
  }
}
