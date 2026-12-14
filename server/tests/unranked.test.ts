import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ApiBeatmap, ApiBeatmapset } from "../osu/types.js";

// config reads DB_PATH once at import time: set it before any import
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unranked-"));
process.env.DB_PATH = path.join(dir, "tracker.db");

// vitest's resolver does not know the node:sqlite builtin yet (see
// twins.test.ts): hand db.ts the module Node itself loads
vi.mock("node:sqlite", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(import.meta.url)("node:sqlite");
});

// what the "API" serves; no test may reach the network
const api = vi.hoisted(() => ({
  set: null as unknown,
  // /beatmaps?ids[]: the status osu! reports per diff, 1 when not listed
  status: new Map<number, number>(),
  asked: [] as number[][],
}));
vi.mock("../osu/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../osu/api.js")>()),
  getBeatmapsetById: async () => api.set,
  getBeatmapsByIds: async (ids: number[]) => {
    api.asked.push(ids);
    // diff ids are set-local: set 900001 owns 1001.., 900004 owns 4001..
    return ids.map((id) => ({ id, beatmapset_id: 900000 + Math.floor(id / 1000), ranked: api.status.get(id) ?? 1 }));
  },
  limiter: { schedule: (fn: () => unknown) => fn() },
}));

const { default: express } = await import("express");
const { closeDb, getDb, getState, setState } = await import("../db/db.js");
const { importOneSet, recheckStatuses } = await import("../sync/catalog.js");
const { dashboardRouter: statsRouter } = await import("../routes/dashboard/index.js");

const diff = (id: number, setId: number, ranked: number) => ({
  id, beatmapset_id: setId, mode_int: 0, version: `diff ${id}`, ranked,
  total_length: 120, hit_length: 110, bpm: 180, cs: 4, ar: 9, accuracy: 8, drain: 5,
  difficulty_rating: 4.5, count_circles: 300, count_sliders: 100, count_spinners: 1,
  max_combo: 600, last_updated: "2026-01-01T00:00:00Z", checksum: `md5-${id}`,
});
const set = (id: number, ranked: number, diffs: ReturnType<typeof diff>[]) =>
  ({
    id, artist: "Artist", title: `Title ${id}`, creator: "mapper", user_id: 1, ranked,
    ranked_date: [1, 2, 4].includes(ranked) ? "2026-03-01T00:00:00Z" : null,
    submitted_date: "2025-12-01T00:00:00Z", beatmaps: diffs,
  }) as unknown as ApiBeatmapset;
// diff ids are set-local: set 900001 owns 1001.., 900002 owns 2001.., etc.
const UNRANKED = 900001; // diffs 1001 (played) and 1002
const STAYS = 900002; // diff 2001, ranked the same year
const LOVED = 900003; // diffs 3001..3003
const LATER = 900004; // diffs 4001, 4002: unranked, found by the re-check

let base = "";
let server: ReturnType<ReturnType<typeof express>["listen"]>;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  // the web-page fallback of importOneSet: "not found", nothing leaves the machine
  vi.stubGlobal("fetch", (url: string | URL, init?: RequestInit) =>
    base && String(url).startsWith(base)
      ? realFetch(url, init)
      : Promise.resolve(new Response("", { status: 404 }))
  );
  const app = express();
  app.use("/api", statsRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

afterAll(() => {
  server?.close();
  vi.unstubAllGlobals();
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Bucket { total: number; played: number }
const stats = async () => {
  const s = (await (await fetch(`${base}/stats?ruleset=0`)).json()) as {
    totals: { total: number; played: number; ranked_total: number; ranked_played: number };
    scoreSums: { lazer: number; classic: number };
    byYear: (Bucket & { year: string })[];
    byStatus: (Bucket & { bucket: string })[];
  };
  return {
    total: s.totals.total,
    played: s.totals.played,
    rankedTotal: s.totals.ranked_total,
    rankedPlayed: s.totals.ranked_played,
    lazer: s.scoreSums.lazer,
    classic: s.scoreSums.classic,
    y2026: s.byYear.find((y) => String(y.year) === "2026"),
    ranked: s.byStatus.find((b) => b.bucket === "ranked"),
  };
};
const statuses = (setId: number) =>
  getDb().prepare("SELECT id, status FROM beatmaps WHERE beatmapset_id = ? ORDER BY id").all(setId);
// rows of a diff in scores, beatmap_user, convert_attrs, modded_sr, country_events
const tied = (id: number) =>
  ["scores", "beatmap_user", "convert_attrs", "modded_sr", "country_events"].map(
    (t) => (getDb().prepare(`SELECT COUNT(*) n FROM ${t} WHERE beatmap_id = ?`).get(id) as { n: number }).n
  );
const quietLog = () => vi.spyOn(console, "log").mockImplementation(() => {});

describe("a ranked set that gets unranked", () => {
  it("leaves the totals, the clears and the score sums, its rows and scores are deleted", async () => {
    api.set = set(UNRANKED, 1, [diff(1001, UNRANKED, 1), diff(1002, UNRANKED, 1)]);
    expect((await importOneSet(UNRANKED)).newIds).toEqual([1001, 1002]);
    api.set = set(STAYS, 1, [diff(2001, STAYS, 1)]);
    await importOneSet(STAYS);

    const db = getDb();
    db.prepare(
      `INSERT INTO scores (id, beatmap_id, user_id, ruleset, ended_at, rank, accuracy,
         max_combo, total_score, fc_state, passed)
       VALUES (5001, 1001, 1, 0, '2026-03-02T00:00:00Z', 'S', 0.98, 600, 900000, 1, 1)`
    ).run();
    db.prepare(
      `INSERT INTO beatmap_user (beatmap_id, ruleset, played, best_lazer_score_id, fetched_at)
       VALUES (1001, 0, 1, 5001, '2026-03-02T00:00:00Z'),
              (1002, 0, 0, NULL, '2026-03-02T00:00:00Z'),
              (2001, 0, 0, NULL, '2026-03-02T00:00:00Z')`
    ).run();
    db.prepare("INSERT INTO convert_attrs (beatmap_id, ruleset, star_rating) VALUES (1001, 1, 3.1)").run();
    db.prepare("INSERT INTO modded_sr (beatmap_id, ruleset, mods, star_rating) VALUES (1001, 0, 'DT', 6.2)").run();
    db.prepare("INSERT INTO country_events (beatmap_id, ruleset, event, at) VALUES (1001, 0, 'gained', '2026-03-02')").run();

    const before = await stats();
    expect(before).toMatchObject({
      total: 3, played: 1, rankedTotal: 3, rankedPlayed: 1, lazer: 900000, classic: 900000,
    });
    expect(before.y2026).toMatchObject({ total: 3, played: 1 });
    expect(before.ranked).toMatchObject({ total: 3, played: 1 });

    // re-read as pending: 1002 was deleted from the set by its mapper, and a
    // brand new pending diff 1003 appeared
    api.set = set(UNRANKED, 0, [diff(1001, UNRANKED, 0), diff(1003, UNRANKED, 0)]);
    const log = quietLog();
    expect((await importOneSet(UNRANKED)).newIds).toEqual([]);
    expect(log).toHaveBeenCalledWith(
      `[sync] unranked: set ${UNRANKED} Artist - Title ${UNRANKED}, 2 diff(s) left ranked/loved`
    );
    log.mockRestore();

    // no restart needed: the cached payload is invalidated, and the score of
    // 1001 no longer counts anywhere
    const after = await stats();
    expect(after).toMatchObject({
      total: 1, played: 0, rankedTotal: 1, rankedPlayed: 0, lazer: 0, classic: 0,
    });
    expect(after.y2026).toMatchObject({ total: 1, played: 0 });
    expect(after.ranked).toMatchObject({ total: 1, played: 0 });
    // gone like on osu!: the diffs and everything tied to them
    expect(statuses(UNRANKED)).toEqual([]);
    expect(tied(1001)).toEqual([0, 0, 0, 0, 0]);
    expect(statuses(STAYS)).toEqual([{ id: 2001, status: 1 }]);

    // ranked again later: the diffs come back as new maps, the old score
    // does not count (it is gone, the map has to be replayed)
    api.set = set(UNRANKED, 1, [diff(1001, UNRANKED, 1), diff(1003, UNRANKED, 1)]);
    expect((await importOneSet(UNRANKED)).newIds).toEqual([1001, 1003]);
    expect(await stats()).toMatchObject({ total: 3, played: 0, lazer: 0 });
  });
});

describe("only some diffs of a set leave", () => {
  it("deletes the diffs listed outside 1/2/4, never the ones the payload omits", async () => {
    api.set = set(LOVED, 4, [diff(3001, LOVED, 4), diff(3002, LOVED, 4), diff(3003, LOVED, 4)]);
    await importOneSet(LOVED);
    // 3002 dropped from loved, 3003 missing from the answer (a payload
    // truncated past ~100 diffs looks the same): the set itself stays loved
    api.set = set(LOVED, 4, [diff(3001, LOVED, 4), diff(3002, LOVED, -2)]);
    const log = quietLog();
    await importOneSet(LOVED);
    expect(log).toHaveBeenCalledWith(
      `[sync] unranked: set ${LOVED} Artist - Title ${LOVED}, 1 diff(s) left ranked/loved`
    );
    log.mockRestore();
    expect(statuses(LOVED)).toEqual([
      { id: 3001, status: 4 },
      { id: 3003, status: 4 },
    ]);
  });
});

describe("automatic status re-check", () => {
  it("re-reads the catalog on a weekly round and re-imports a set that left", async () => {
    setState("ruleset_started_0", "1");
    api.set = set(LATER, 1, [diff(4001, LATER, 1), diff(4002, LATER, 1)]);
    await importOneSet(LATER);
    api.asked.length = 0;

    // first run: the catalog was just read, nothing is due yet
    expect(await recheckStatuses()).toEqual({ sets: 0, newIds: [] });
    expect(api.asked).toEqual([]);

    // osu! unranked the set since; a week later the round reads every
    // stored ranked/loved diff, newest first, and finds it
    api.status.set(4001, 0).set(4002, 0);
    api.set = set(LATER, 0, [diff(4001, LATER, 0), diff(4002, LATER, 0)]);
    setState("status_recheck_round_at", new Date(Date.now() - 8 * 86400_000).toISOString());
    const log = quietLog();
    expect(await recheckStatuses()).toEqual({ sets: 1, newIds: [] });
    log.mockRestore();
    expect(api.asked).toEqual([[4002, 4001, 3003, 3001, 2001, 1003, 1001]]);
    expect(statuses(LATER)).toEqual([]);
    // round finished: the next one starts now, from the newest diff again
    expect(getState("status_recheck_cursor")).toBe("");
    expect(Date.now() - Date.parse(getState("status_recheck_round_at")!)).toBeLessThan(60_000);
  });
});

describe("a row left by 1.39.0 (an unranked diff kept with its status)", () => {
  it("is deleted with its scores at the next start", async () => {
    const db = getDb();
    db.prepare("UPDATE beatmaps SET status = 0 WHERE id = 2001").run();
    db.prepare(
      `INSERT INTO scores (id, beatmap_id, user_id, ruleset, ended_at, rank, accuracy,
         max_combo, total_score, fc_state, passed)
       VALUES (5002, 2001, 1, 0, '2026-03-02T00:00:00Z', 'A', 0.9, 500, 700000, 2, 1)`
    ).run();
    closeDb();
    expect(statuses(STAYS)).toEqual([]); // getDb() reopens: migrations run
    expect(tied(2001)).toEqual([0, 0, 0, 0, 0]);
  });
});
