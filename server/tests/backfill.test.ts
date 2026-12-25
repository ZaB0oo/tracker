import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// config reads these at import time: set them before any import
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backfill-"));
process.env.DB_PATH = path.join(dir, "tracker.db");
process.env.OSU_USER_ID = "42";

// vitest's resolver does not know the node:sqlite builtin yet (see twins.test.ts)
vi.mock("node:sqlite", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(import.meta.url)("node:sqlite");
});

// what the "API" serves; no test may reach the network
const api = vi.hoisted(() => ({
  played: [] as number[], // most_played, one page
  passed: new Set<number>(),
  passedFails: false,
  pages: [] as number[], // offsets asked to most_played
  checks: [] as { sets: number[]; ruleset: number; excludeConverts: boolean }[],
  fetched: [] as number[], // maps whose scores were asked
  urls: [] as string[],
  costs: [] as number[],
  realPassed: null as null | typeof import("../osu/api.js").getBeatmapsPassed,
}));
vi.mock("../osu/http.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../osu/http.js")>()),
  limiter: {
    schedule: (fn: () => unknown, _p: string, cost = 1) => (api.costs.push(cost), fn()),
  },
  netFetch: async (url: string) => {
    api.urls.push(url);
    return new Response(JSON.stringify({ beatmaps_passed: [{ id: 7 }] }));
  },
}));
vi.mock("../osu/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../osu/auth.js")>()),
  getToken: async () => "token",
}));
vi.mock("../osu/api.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../osu/api.js")>();
  api.realPassed = real.getBeatmapsPassed;
  return {
    ...real,
    getMostPlayed: async (_user: number, offset: number) => {
      api.pages.push(offset);
      return offset === 0 ? api.played.map((beatmap_id) => ({ beatmap_id })) : [];
    },
    getBeatmapsPassed: async (_u: number, sets: number[], ruleset: number, excludeConverts: boolean) => {
      api.checks.push({ sets, ruleset, excludeConverts });
      if (api.passedFails) throw new Error("HTTP 422");
      return [...api.passed];
    },
    getUserBeatmapScores: async (id: number) => (api.fetched.push(id), []),
  };
});

const { closeDb, getDb, getState, setState } = await import("../db/db.js");
const { importUnfinished, resumeBackfill } = await import("../sync/backfill.js");

// 1,000 sets of 10 std diffs: set s owns s*100 .. s*100+9 (10,000 maps, a big import)
const db = getDb();
db.exec("BEGIN");
for (let s = 1; s <= 1000; s++) {
  db.prepare("INSERT INTO beatmapsets (id, status) VALUES (?, 1)").run(s);
  for (let k = 0; k < 10; k++)
    db.prepare("INSERT INTO beatmaps (id, beatmapset_id, status, ruleset) VALUES (?, ?, 1, 0)").run(s * 100 + k, s);
}
db.exec("COMMIT");
setState("ruleset_started_0", "1");

const unfetched = () =>
  (db.prepare(
    `SELECT COUNT(*) n FROM beatmaps b LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = 0
     WHERE u.fetched_at IS NULL`
  ).get() as { n: number }).n;

beforeEach(() => {
  for (const k of ["pages", "checks", "fetched", "urls", "costs"] as const) api[k].length = 0;
  api.passedFails = false;
});

afterAll(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("score import", () => {
  it("fetches the played maps first, then only the passed ones among the rest", async () => {
    api.played = [105, 999999]; // 999999: a graveyard play, not in the catalog
    api.passed = new Set([105, 203, 50007]); // 203 and 50007: passed, missing from most_played
    await resumeBackfill();

    expect(api.pages).toEqual([0, 100]);
    expect(api.fetched).toEqual([105, 203, 50007]);
    expect(api.checks).toHaveLength(100); // 1,000 sets, 10 per call
    expect(api.checks[0]).toEqual({ sets: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], ruleset: 0, excludeConverts: true });
    expect(unfetched()).toBe(0);
    expect(getState("backfill_played")).toBeNull(); // dropped once the import is done
  });

  it("asks every map when the passed check fails, without listing a small backlog", async () => {
    db.prepare("UPDATE beatmap_user SET fetched_at = NULL WHERE beatmap_id < 300").run();
    api.passedFails = true;
    await resumeBackfill();

    expect(api.pages).toEqual([]);
    expect(api.fetched).toHaveLength(20); // sets 1 and 2
    expect(unfetched()).toBe(0);
  });

  it("picks up an import an older version left half done, without redoing a map", async () => {
    // what 1.41 left: sets 1..500 and the first half of set 501 imported
    db.prepare("UPDATE beatmap_user SET fetched_at = NULL").run();
    db.prepare("UPDATE beatmap_user SET fetched_at = '2026-01-01 00:00:00' WHERE beatmap_id < 50105").run();
    api.passed = new Set([50102, 50107, 70001]); // 50102 was already imported
    await resumeBackfill();

    expect(api.pages).toEqual([]); // under 10,000 maps left: no listing
    expect(api.checks[0].sets).toEqual([501, 502, 503, 504, 505, 506, 507, 508, 509, 510]);
    expect(api.fetched).toEqual([50107, 70001]);
    expect(unfetched()).toBe(0);
    const kept = db.prepare(
      "SELECT COUNT(*) n FROM beatmap_user WHERE beatmap_id < 50105 AND fetched_at = '2026-01-01 00:00:00'"
    ).get() as { n: number };
    expect(kept.n).toBe(5005); // sets 1..500 and 5 diffs of set 501, untouched
  });

  it("never runs two imports at once: a second ask joins the first", async () => {
    db.prepare("UPDATE beatmap_user SET fetched_at = NULL WHERE beatmap_id < 200").run();
    api.passed = new Set([105]);
    const first = resumeBackfill();
    expect(resumeBackfill()).toBe(first);
    await first;
    expect(api.fetched).toEqual([105]);
  });

  it("tells when an import was left unfinished, a paused mode aside", () => {
    expect(importUnfinished()).toBe(false);
    db.prepare("UPDATE beatmap_user SET fetched_at = NULL WHERE beatmap_id = 100").run();
    expect(importUnfinished()).toBe(true);
    setState("backfill_paused_m0", "1");
    expect(importUnfinished()).toBe(false);
    setState("backfill_paused_m0", "0");
  });

  it("asks osu! for diff reduction passes and bills one request per set", async () => {
    expect(await api.realPassed!(42, [11, 12, 13], 1, false)).toEqual([7]);
    expect(api.costs).toEqual([3]);
    expect(api.urls[0]).toMatch(
      /\/users\/42\/beatmaps-passed\?beatmapset_ids\[\]=11&beatmapset_ids\[\]=12&beatmapset_ids\[\]=13&ruleset_id=1&exclude_converts=false&no_diff_reduction=false$/
    );
  });
});
