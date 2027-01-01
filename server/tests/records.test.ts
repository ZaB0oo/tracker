import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

// config reads DB_PATH once at import time: set it before any import
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "records-"));
process.env.DB_PATH = path.join(dir, "tracker.db");

// vitest's resolver does not know the node:sqlite builtin yet (see
// twins.test.ts): hand db.ts the module Node itself loads
vi.mock("node:sqlite", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(import.meta.url)("node:sqlite");
});

const { default: express } = await import("express");
const { closeDb, getDb } = await import("../db/db.js");
const { dashboardRouter } = await import("../routes/dashboard/index.js");

let base = "";
let server: ReturnType<ReturnType<typeof express>["listen"]>;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  // every modded rating is cached: nothing may leave the machine anyway
  vi.stubGlobal("fetch", (url: string | URL, init?: RequestInit) =>
    base && String(url).startsWith(base)
      ? realFetch(url, init)
      : Promise.reject(new Error(`network disabled in tests: ${url}`))
  );
  const app = express();
  app.use("/api", dashboardRouter);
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

it("finds the hardest FC even past the first 1000 contenders", async () => {
  const db = getDb();
  db.prepare("INSERT INTO beatmapsets (id, status, artist, title) VALUES (1, 1, 'a', 't')").run();
  const map = db.prepare("INSERT INTO beatmaps (id, beatmapset_id, status, version, star_rating) VALUES (?, 1, 1, ?, ?)");
  const score = db.prepare(
    `INSERT INTO scores (id, beatmap_id, user_id, ended_at, rank, accuracy, max_combo, total_score, fc_state, mods)
     VALUES (?, ?, 1, '2026-01-01T00:00:00Z', 'S', 0.98, 500, 900000, 0, ?)`
  );
  const sr = db.prepare("INSERT INTO modded_sr (beatmap_id, ruleset, mods, star_rating) VALUES (?, 0, 'DT', 6)");
  // 1100 DT FCs on 5* maps: a 9* ceiling each, 6* once rated
  for (let id = 1; id <= 1100; id++) {
    map.run(id, `dt ${id}`, 5);
    score.run(id, id, '[{"acronym":"DT"}]');
    sr.run(id);
  }
  // the real record, a nomod FC whose 7.2* ceiling sorts after all of them
  map.run(2000, "nomod", 7.2);
  score.run(2000, 2000, "[]");

  const rec = (await (await fetch(`${base}/records?ruleset=0`)).json()) as {
    bestFcSr: { mapId: number; value: number; mods: string[] };
  };
  expect(rec.bestFcSr).toMatchObject({ mapId: 2000, value: 7.2, mods: [] });
});

it("refreshes the mean global position after a minute, and only that", async () => {
  const db = getDb();
  type Rec = { bestFcSr: { value: number }; stats: { avgGlobalRank: number | null } };
  const get = async () => (await (await fetch(`${base}/records?ruleset=0`)).json()) as Rec;
  // ranks move without a new score: the global sweep writes them directly
  db.prepare("INSERT INTO beatmap_user (beatmap_id, ruleset, played, global_rank) VALUES (2000, 0, 1, 10)").run();
  // and a rating changing behind the cache must NOT be picked up: nothing is pending
  db.prepare("UPDATE modded_sr SET star_rating = 9").run();
  expect((await get()).stats.avgGlobalRank).toBeNull(); // still the cached answer
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
  try {
    const rec = await get();
    expect(rec.stats.avgGlobalRank).toBe(10);
    expect(rec.bestFcSr.value).toBe(7.2);
  } finally {
    vi.restoreAllMocks();
  }
});

it("keeps the current year reachable on the heatmap before its first clear", async () => {
  // every clear above is dated 2026; a new year has begun without one
  vi.useFakeTimers({ now: Date.UTC(2030, 0, 1), toFake: ["Date"] });
  try {
    const daily = (await (await fetch(`${base}/daily?ruleset=0&year=2026`)).json()) as {
      years: { min: number; max: number };
    };
    expect(daily.years).toEqual({ min: 2026, max: 2030 });
  } finally {
    vi.useRealTimers();
  }
});
