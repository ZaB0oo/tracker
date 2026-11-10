/**
 * Sending to Discord: one queue, drained in the background, so a Discord
 * outage never blocks the sync. Also remembers the best posts it sent, so
 * honors that arrive late can be edited into them (bestPosts.ts).
 */
import type { BestEvent } from "./bestPosts.js";
import { getWebhookEntries, getWebhookUrls, kindFlag, type MessageKind } from "./webhooks.js";

export const logError = (e: unknown, ctx: string) =>
  console.error(`[${ctx}] ${e instanceof Error ? e.message : String(e)}`);

export interface Embed {
  title?: string;
  description?: string;
  color: number;
  url?: string;
  author?: { name: string; icon_url?: string; url?: string };
  image?: { url: string };
  footer?: { text: string };
}

interface WebhookMessage {
  content?: string;
  embeds: Embed[];
  /** what this message is, so per-webhook filters can route it
   * (undefined: administrative, e.g. a test, goes everywhere) */
  kind?: MessageKind;
  /** best notifications: the event behind each embed (index-aligned), so a
   * deferred honors confirmation can edit the already-posted message */
  meta?: { events: BestEvent[]; author: Embed["author"] | undefined };
}

const queue: WebhookMessage[] = [];

let draining = false;

/** characters Discord counts toward its 6000-char combined embed cap */
const embedChars = (e: Embed) =>
  (e.title?.length ?? 0) +
  (e.description?.length ?? 0) +
  (e.footer?.text.length ?? 0) +
  (e.author?.name.length ?? 0);

/** stay under Discord's 6000 combined cap with margin for serialization */
const EMBED_BUDGET = 5800;

export function enqueue(message: WebhookMessage): void {
  if (getWebhookUrls().length === 0) return;
  // Discord caps the COMBINED characters of one message's embeds at 6000
  // (each embed alone already fits: descriptions are cut at 4000). Five
  // long custom-template embeds can blow past it and the whole message
  // would bounce with a 400, so an oversized batch is split here, where
  // every sender goes through.
  if (message.embeds.length > 1) {
    const parts: WebhookMessage[] = [];
    let cur: Embed[] = [];
    let curEv: BestEvent[] = [];
    let chars = 0;
    const part = (): WebhookMessage =>
      message.meta
        ? { embeds: cur, kind: message.kind, meta: { events: curEv, author: message.meta.author } }
        : { embeds: cur, kind: message.kind };
    message.embeds.forEach((e, i) => {
      const c = embedChars(e);
      if (cur.length > 0 && chars + c > EMBED_BUDGET) {
        parts.push(part());
        cur = [];
        curEv = [];
        chars = 0;
      }
      cur.push(e);
      // the events stay index-aligned with the embeds through the split
      if (message.meta) curEv.push(message.meta.events[i]);
      chars += c;
    });
    parts.push(part());
    parts[0].content = message.content;
    queue.push(...parts);
  } else {
    queue.push(message);
  }
  if (!draining) void drain();
}

async function drain(): Promise<void> {
  draining = true;
  try {
    while (queue.length > 0) {
      // re-read per message: the webhook list can change (or be cleared)
      // while a long batch drains, and the messages must follow the setting
      // rather than the list captured when the queue started
      const entries = getWebhookEntries();
      if (entries.length === 0) {
        queue.length = 0;
        break;
      }
      const message = queue[0];
      // per-webhook routing: each channel only gets the kinds it asked for
      const urls = entries
        .filter((e) => (message.kind == null ? true : kindFlag(e, message.kind)))
        .map((e) => e.url);
      // every configured webhook receives the same message; one failing
      // channel never blocks the others
      const targets: { url: string; messageId: string }[] = [];
      for (const url of urls) {
        let attempts = 0;
        for (;;) {
          attempts++;
          try {
            // best notifications ask Discord for the created message back
            // (?wait=true): its id is what lets a deferred honors
            // confirmation edit the embed later
            const postUrl = message.meta
              ? `${url}${url.includes("?") ? "&" : "?"}wait=true`
              : url;
            // deadline: a hung webhook connection kept `draining` true
            // forever and silently froze every later notification
            const res = await fetch(postUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                content: message.content,
                embeds: message.embeds,
              }),
              signal: AbortSignal.timeout(30_000),
            });
            if (res.status === 429) {
              // capped: a webhook permanently answering 429 must not hold
              // the whole queue hostage
              if (attempts >= 6) {
                logError("HTTP 429 (gave up)", "discord webhook");
                break;
              }
              const body = (await res.json().catch(() => null)) as
                | { retry_after?: number }
                | null;
              await sleep(Math.min((body?.retry_after ?? 2) * 1000, 30_000));
              continue;
            }
            if (!res.ok && attempts < 3) {
              await sleep(2000);
              continue;
            }
            if (!res.ok) logError(`HTTP ${res.status}`, "discord webhook");
            else if (message.meta) {
              const body = (await res.json().catch(() => null)) as
                | { id?: string }
                | null;
              if (body?.id) targets.push({ url, messageId: String(body.id) });
            }
            break;
          } catch (e) {
            if (attempts >= 3) {
              logError(e, "discord webhook");
              break;
            }
            await sleep(2000);
          }
        }
      }
      if (targets.length > 0) registerHonorWatch(targets, message);
      queue.shift();
    }
  } finally {
    draining = false;
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The leaderboards can lag behind a fresh submit: the notification often goes
// out before the API sees the score on top, and only the deferred confirms
// (or the sweeps) discover the country #1 / global top afterwards. Each best
// message is therefore remembered here (webhook message id + its events);
// when a later check upgrades the honors of a watched map, the posted embed
// is rebuilt and PATCHed in place, so the message ends up telling the truth.

export interface SentBestMessage {
  /** the same message as posted on each webhook (one id per channel) */
  targets: { url: string; messageId: string }[];
  embeds: Embed[];
}

export const honorWatch = new Map<
  string, // `${ruleset}:${beatmapId}`
  {
    msg: SentBestMessage; // shared by the embeds of one message
    idx: number;
    event: BestEvent;
    author: Embed["author"] | undefined;
    at: number;
  }
>();

const HONOR_WATCH_TTL_MS = 24 * 3600_000;

const HONOR_WATCH_MAX = 300;

export const hasAllHonors = (e: BestEvent): boolean =>
  e.countryFirst === true && e.globalRank != null && e.globalRank <= 100;

function pruneHonorWatch(): void {
  const now = Date.now();
  for (const [k, v] of honorWatch)
    if (now - v.at > HONOR_WATCH_TTL_MS) honorWatch.delete(k);
  while (honorWatch.size > HONOR_WATCH_MAX)
    honorWatch.delete(honorWatch.keys().next().value!);
}

function registerHonorWatch(
  targets: { url: string; messageId: string }[],
  message: WebhookMessage
): void {
  if (!message.meta) return;
  pruneHonorWatch();
  const msg: SentBestMessage = { targets, embeds: message.embeds };
  message.meta.events.forEach((event, idx) => {
    const key = `${event.ruleset}:${event.beatmapId}`;
    // a newer best supersedes any older watch on the map: honors discovered
    // from now on belong to THIS message, never to the superseded one
    honorWatch.delete(key);
    if (hasAllHonors(event)) return; // nothing more can arrive
    honorWatch.set(key, {
      msg,
      idx,
      event,
      author: message.meta!.author,
      at: Date.now(),
    });
  });
}
