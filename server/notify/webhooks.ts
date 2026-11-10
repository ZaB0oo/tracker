/**
 * Discord settings: the webhooks (max 5), what each one receives, and the
 * template of the best posts. Stored in the settings table, never in the repo.
 */
import { getState, setState } from "../db/db.js";

const WEBHOOK_RE = /^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\/\d+\/[\w-]+$/;

interface DiscordSettings {
  webhookSet: boolean;
  /** the configured webhooks, URL masked for display (token hidden). The
   * per-webhook flags are the ONLY routing truth: the historical global
   * bests/metrics switches were folded into them (see the migration). */
  webhooks: {
    url: string;
    name: string;
    bests: boolean;
    metrics: boolean;
    snipes: boolean;
    topLoss: boolean;
  }[];
  template: DiscordTemplate;
}

/** the best-notification layout, editable in the settings */
interface DiscordTemplate {
  /** embed title (placeholders allowed) */
  title: string;
  /** embed description, one template line per embed line */
  body: string;
  cover: boolean;
  footer: boolean;
  author: boolean;
}

/** the built-in layout, exactly the historical rendering */
export const DEFAULT_TEMPLATE: DiscordTemplate = {
  title: "{new} {artist} - {title} [{diff}] {srb}",
  body: [
    "**{grade}** {mods} · **{score}** · {acc} {fc} · {when}",
    "**{combo}**{maxcombo} · {hits} · **{pp}**",
    "{mapstats}",
    "{honors}",
  ].join("\n"),
  cover: true,
  footer: true,
  author: true,
};

export function getDiscordTemplate(): DiscordTemplate {
  try {
    const raw = getState("discord_template");
    if (!raw) return DEFAULT_TEMPLATE;
    const t = JSON.parse(raw) as Partial<DiscordTemplate>;
    return {
      title:
        typeof t.title === "string" && t.title.trim() !== ""
          ? t.title
          : DEFAULT_TEMPLATE.title,
      body:
        typeof t.body === "string" && t.body.trim() !== ""
          ? t.body
          : DEFAULT_TEMPLATE.body,
      cover: t.cover !== false,
      footer: t.footer !== false,
      author: t.author !== false,
    };
  } catch {
    return DEFAULT_TEMPLATE;
  }
}

/**
 * The configured webhooks (url + display name). Stored as a JSON array of
 * objects; plain strings from the first multi-webhook version and the
 * historical single-URL key are both read as fallbacks so existing setups
 * keep working, and everything is rewritten in the new shape on first write.
 */
interface WebhookEntry {
  url: string;
  /** display name so several servers stay tellable apart ("" = unnamed) */
  name: string;
  /** this webhook receives best-score notifications */
  bests: boolean;
  /** this webhook receives metric milestone / progress posts */
  metrics: boolean;
  /** this webhook receives "country #1 lost" (sniped) notifications. Opt-in:
   * defaults to false so existing setups don't suddenly get new posts. */
  snipes: boolean;
  /** this webhook receives "global top lost" (left/dropped a top-100 tier)
   * notifications. Opt-in, same reasoning. */
  topLoss: boolean;
}

/**
 * One-shot: the pre-1.28.1 GLOBAL bests/metrics switches duplicated the
 * per-webhook columns (a webhook could show "Bests ✓" while the hidden
 * global gate silently dropped everything). A global switch that was OFF is
 * folded into every entry's flag, then both keys are retired: the table
 * columns are the single source of truth from here on.
 */
let globalsMigrated = false;

export function migrateGlobalToggles(): void {
  if (globalsMigrated) return;
  globalsMigrated = true;
  const offBests = getState("discord_notify_bests") === "0";
  const offMetrics = getState("discord_notify_metrics") === "0";
  if (offBests || offMetrics) {
    const list = getWebhookEntries().map((e) => ({
      ...e,
      bests: offBests ? false : e.bests,
      metrics: offMetrics ? false : e.metrics,
    }));
    writeWebhookEntries(list);
  }
  setState("discord_notify_bests", "");
  setState("discord_notify_metrics", "");
}

export function getWebhookEntries(): WebhookEntry[] {
  const raw = getState("discord_webhook_urls");
  if (raw) {
    try {
      const arr = JSON.parse(raw) as unknown;
      if (Array.isArray(arr))
        return arr
          .map((e): WebhookEntry | null => {
            if (typeof e === "string")
              return e
                ? { url: e, name: "", bests: true, metrics: true, snipes: false, topLoss: false }
                : null;
            if (e && typeof e === "object" && typeof (e as { url?: unknown }).url === "string") {
              const o = e as {
                url: string;
                name?: unknown;
                bests?: unknown;
                metrics?: unknown;
                snipes?: unknown;
                topLoss?: unknown;
              };
              return {
                url: o.url,
                name: String(o.name ?? "").slice(0, 60),
                bests: o.bests !== false,
                metrics: o.metrics !== false,
                // strict === true: entries stored before these kinds existed
                // stay OFF (the flags above default ON for the same reason
                // they always did: they predate the columns)
                snipes: o.snipes === true,
                topLoss: o.topLoss === true,
              };
            }
            return null;
          })
          .filter((e): e is WebhookEntry => e != null && e.url !== "");
    } catch {
      /* fall through to the legacy key */
    }
  }
  const legacy = getState("discord_webhook_url");
  return legacy
    ? [{ url: legacy, name: "", bests: true, metrics: true, snipes: false, topLoss: false }]
    : [];
}

export function getWebhookUrls(): string[] {
  return getWebhookEntries().map((e) => e.url);
}

const MAX_WEBHOOKS = 5;

/** message kinds a webhook can subscribe to, column by column */
export type MessageKind = "best" | "metric" | "snipe" | "toploss";

export const kindFlag = (e: WebhookEntry, kind: MessageKind): boolean =>
  kind === "best" ? e.bests : kind === "metric" ? e.metrics : kind === "snipe" ? e.snipes : e.topLoss;

/** does at least one webhook receive this message kind? */
export function hasKindTarget(kind: MessageKind): boolean {
  return getWebhookEntries().some((e) => kindFlag(e, kind));
}

function writeWebhookEntries(list: WebhookEntry[]): void {
  setState("discord_webhook_urls", JSON.stringify(list.slice(0, MAX_WEBHOOKS)));
  setState("discord_webhook_url", ""); // the legacy key is retired
}

/** URL shown in the settings list: webhook id kept, token hidden */
const maskWebhook = (u: string): string =>
  u.replace(/(\/api\/webhooks\/\d+\/).+$/, (_m, p: string) => `${p}····${u.slice(-4)}`);

export function getDiscordSettings(): DiscordSettings {
  migrateGlobalToggles();
  const entries = getWebhookEntries();
  return {
    webhookSet: entries.length > 0,
    webhooks: entries.map((e) => ({
      url: maskWebhook(e.url),
      name: e.name,
      bests: e.bests,
      metrics: e.metrics,
      snipes: e.snipes,
      topLoss: e.topLoss,
    })),
    template: getDiscordTemplate(),
  };
}

export function setDiscordSettings(o: {
  webhookUrl?: string | null; // legacy single-URL field: "" clears the list, a URL replaces it
  /** append one webhook to the list (deduplicated, capped) */
  webhookAdd?: string;
  /** display name for the webhook being added */
  webhookAddName?: string;
  /** remove the webhook at this index of the stored list */
  webhookRemoveAt?: number;
  /** edit the webhook at this index (partial: only given fields change) */
  webhookUpdateAt?: number;
  webhookUpdate?: {
    name?: string;
    url?: string;
    bests?: boolean;
    metrics?: boolean;
    snipes?: boolean;
    topLoss?: boolean;
  };
  /** null resets to the default layout */
  template?: {
    title?: unknown;
    body?: unknown;
    cover?: unknown;
    footer?: unknown;
    author?: unknown;
  } | null;
}): string | null {
  if (o.webhookUrl != null) {
    const url = o.webhookUrl.trim();
    if (url !== "" && !WEBHOOK_RE.test(url))
      return "invalid webhook URL (expected https://discord.com/api/webhooks/...)";
    writeWebhookEntries(
      url === ""
        ? []
        : [{ url, name: "", bests: true, metrics: true, snipes: false, topLoss: false }]
    );
  }
  if (o.webhookAdd != null) {
    const url = o.webhookAdd.trim();
    if (!WEBHOOK_RE.test(url))
      return "invalid webhook URL (expected https://discord.com/api/webhooks/...)";
    const list = getWebhookEntries();
    if (!list.some((e) => e.url === url)) {
      if (list.length >= MAX_WEBHOOKS) return `${MAX_WEBHOOKS} webhooks max`;
      list.push({
        url,
        name: String(o.webhookAddName ?? "").trim().slice(0, 60),
        bests: true,
        metrics: true,
        snipes: false,
        topLoss: false,
      });
      writeWebhookEntries(list);
    }
  }
  if (o.webhookUpdateAt != null && o.webhookUpdate != null) {
    const list = getWebhookEntries();
    const i = Math.floor(o.webhookUpdateAt);
    if (!Number.isInteger(i) || i < 0 || i >= list.length)
      return "no webhook at this position";
    const u = o.webhookUpdate;
    if (u.url != null && u.url.trim() !== "") {
      const url = u.url.trim();
      if (!WEBHOOK_RE.test(url))
        return "invalid webhook URL (expected https://discord.com/api/webhooks/...)";
      if (list.some((e, j) => j !== i && e.url === url))
        return "this webhook is already in the list";
      list[i].url = url;
    }
    if (u.name != null) list[i].name = u.name.trim().slice(0, 60);
    if (u.bests != null) list[i].bests = u.bests;
    if (u.metrics != null) list[i].metrics = u.metrics;
    if (u.snipes != null) list[i].snipes = u.snipes;
    if (u.topLoss != null) list[i].topLoss = u.topLoss;
    writeWebhookEntries(list);
  }
  if (o.webhookRemoveAt != null) {
    const list = getWebhookEntries();
    const i = Math.floor(o.webhookRemoveAt);
    // Number.isInteger also rejects NaN, which passes both < and >= guards
    // and would make splice silently delete the FIRST webhook
    if (!Number.isInteger(i) || i < 0 || i >= list.length)
      return "no webhook at this position";
    list.splice(i, 1);
    writeWebhookEntries(list);
  }
  if (o.template !== undefined) {
    if (o.template === null) setState("discord_template", "");
    else
      setState(
        "discord_template",
        JSON.stringify({
          title: String(o.template.title ?? "").slice(0, 256),
          body: String(o.template.body ?? "").slice(0, 1800),
          cover: o.template.cover !== false,
          footer: o.template.footer !== false,
          author: o.template.author !== false,
        })
      );
  }
  return null;
}
