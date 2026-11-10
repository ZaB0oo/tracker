export interface DisplayPrefs {
  wither: boolean;
  /** Performance tile counts locally estimated pp (default on) */
  estPerf: boolean;
}

/** editable layout of the Discord best notifications */
export interface DiscordTemplate {
  title: string;
  body: string;
  cover: boolean;
  footer: boolean;
  author: boolean;
}

/** a random best rendered into template variables + embed chrome */
export interface DiscordSample {
  vars: Record<string, string>;
  cover: string | null;
  footer: string | null;
  author: { name: string; icon_url?: string } | null;
}

export async function fetchDiscordSample(
  ruleset = 0,
  honors = false
): Promise<DiscordSample> {
  const res = await fetch(
    `/api/settings/discord-sample?ruleset=${ruleset}${honors ? "&honors=1" : ""}`
  );
  if (!res.ok) throw new Error(`discord sample: HTTP ${res.status}`);
  return res.json();
}

export interface Settings {
  apiRpm: number;
  /** highest rate the server accepts (60, the documented osu! limit) */
  apiRpmMax: number;
  pollIntervalSeconds: number;
  countryRecheckHours: number;
  globalRecheckHours: number;
  display: DisplayPrefs;
  discord: {
    webhookSet: boolean;
    /** the configured webhooks, URL masked for display (token hidden);
     * their per-kind flags are the only notification routing */
    webhooks: {
      url: string;
      name: string;
      bests: boolean;
      metrics: boolean;
      /** "country #1 lost" (sniped) posts, opt-in */
      snipes: boolean;
      /** "global top lost" (dropped a top-100 tier) posts, opt-in */
      topLoss: boolean;
    }[];
    template: DiscordTemplate;
    templateDefault: DiscordTemplate;
  };
  oauth: { clientId: string; userId: number; secretSet: boolean };
  /** path to LazerCollectionImporter.exe ("" = not configured) */
  lazerImporterPath: string;
  /** tracked rulesets (0 osu, always present, 1 taiko, 2 catch, 3 mania) */
  activeRulesets: number[];
  info: { port: number };
}

/** Uploads a tracker.db; applied at the next app restart (staged swap). */
export async function postImportDb(file: File): Promise<string> {
  const res = await fetch("/api/settings/import-db", {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: file,
  });
  const json = (await res.json().catch(() => ({}))) as {
    error?: string;
    note?: string;
  };
  if (!res.ok) throw new Error(json.error ?? `import-db: HTTP ${res.status}`);
  return json.note ?? "Import staged: restart the app to apply.";
}

export async function postDiscordTest(): Promise<void> {
  const res = await fetch("/api/settings/discord-test", { method: "POST" });
  const json = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(json.error ?? `discord test: HTTP ${res.status}`);
}

/** posts a random real best through the live notification pipeline */
export async function postDiscordTestBest(ruleset = 0): Promise<void> {
  const res = await fetch("/api/settings/discord-test-best", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ruleset }),
  });
  const json = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(json.error ?? `discord test best: HTTP ${res.status}`);
}

export async function fetchSettings(): Promise<Settings> {
  const res = await fetch("/api/settings");
  if (!res.ok) throw new Error(`settings: HTTP ${res.status}`);
  return res.json();
}

export async function postSettings(payload: {
  apiRpm?: number;
  pollIntervalSeconds?: number;
  countryRecheckHours?: number;
  globalRecheckHours?: number;
  display?: Partial<DisplayPrefs>;
  discord?: {
    webhookUrl?: string;
    /** append one webhook to the list (up to 5, deduplicated) */
    webhookAdd?: string;
    /** display name for the webhook being added */
    webhookAddName?: string;
    /** remove the webhook at this index of the configured list */
    webhookRemoveAt?: number;
    /** edit the webhook at this index (only the given fields change) */
    webhookUpdateAt?: number;
    webhookUpdate?: {
      name?: string;
      url?: string;
      bests?: boolean;
      metrics?: boolean;
      snipes?: boolean;
      topLoss?: boolean;
    };
    template?: DiscordTemplate | null;
  };
  clientId?: string | number;
  clientSecret?: string | number;
  userId?: string | number;
  lazerImporterPath?: string;
  activeRulesets?: number[];
}): Promise<void> {
  const res = await fetch("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    // surface the server's explanation ("invalid apiRpm (1..60...)"), not
    // just the status code
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(json.error ?? `settings: HTTP ${res.status}`);
  }
}
