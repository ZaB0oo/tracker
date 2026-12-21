import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import type { SoloScore } from "../osu/types.js";

// config reads these once at import time: set them before any import
const ME = 42;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "country-"));
process.env.DB_PATH = path.join(dir, "tracker.db");
process.env.OSU_USER_ID = String(ME);

// vitest's resolver does not know the node:sqlite builtin yet (see twins.test.ts)
vi.mock("node:sqlite", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(import.meta.url)("node:sqlite");
});

const { closeDb, getDb } = await import("../db/db.js");
const { migrate } = await import("../db/migrations.js");
const { applyCountryCheck, isCountryPaused, pauseCountrySweep, requeueCountryChecks, runCountrySweep } =
  await import("../sync/checks/country.js");
const { BELT_MAX, beltHits, recheckHours } = await import("../sync/checks/shared.js");
const { running } = await import("../sync/status.js");

const OLD = "2023-04-04T17:30:57Z";
const score = (userId: number, endedAt = OLD) =>
  ({ user_id: userId, user: { username: `user ${userId}` }, ended_at: endedAt }) as unknown as SoloScore;
const state = () =>
  getDb().prepare("SELECT country_first AS first, country_checked_at AS checked FROM beatmap_user WHERE beatmap_id = 1").get() as
    { first: number; checked: string | null };
const events = () =>
  (getDb().prepare("SELECT event, by_username FROM country_events ORDER BY id").all() as { event: string; by_username: string | null }[])
    .map((e) => `${e.event} ${e.by_username ?? ""}`.trim());

// one map whose #1 is held
beforeEach(() => {
  beltHits.clear();
  getDb().exec(`DELETE FROM country_events; DELETE FROM beatmap_user; DELETE FROM beatmaps; DELETE FROM beatmapsets;
    INSERT INTO beatmapsets (id, status) VALUES (1, 1);
    INSERT INTO beatmaps (id, beatmapset_id, status) VALUES (1, 1, 1);
    INSERT INTO beatmap_user (beatmap_id, ruleset, played, country_first, country_checked_at)
      VALUES (1, 0, 1, 1, '2026-01-01 00:00:00')`);
});
afterAll(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

it("records a snipe when my score sits below the sniper's", () => {
  applyCountryCheck(1, [score(7), score(ME)], false);
  expect(events()).toEqual(["lost user 7"]);
  expect(state().first).toBe(0);
});

it.each([["everyone but me", [score(7), score(8)]], ["nobody", []]])(
  "keeps a held #1 when the leaderboard lists %s",
  (_label, board) => {
    applyCountryCheck(1, board, false);
    expect(events()).toEqual([]);
    expect(state()).toEqual({ first: 1, checked: null }); // queued for a retry
    for (let i = 1; i < BELT_MAX; i++) applyCountryCheck(1, board, false);
    expect(events()).toEqual([]);
    expect(state().first).toBe(1);
    expect(state().checked).not.toBeNull(); // parked until the stale re-check
  }
);

// the #1 was lost on 2026-12-19 to user 7's score
const loseTo = (scoreAt: string) =>
  getDb().exec(`UPDATE beatmap_user SET country_first = 0;
    INSERT INTO country_events (beatmap_id, ruleset, event, at, score_at, by_user_id, by_username)
      VALUES (1, 0, 'lost', '2026-12-19 20:00:58', '${scoreAt}', 7, 'user 7')`);

it.each([
  ["removes a loss disproved by the leaderboard", [score(ME, "2025-10-08T13:54:49Z"), score(7)], [], 1],
  ["keeps a loss whose sniper left the leaderboard", [score(ME, "2025-10-08T13:54:49Z"), score(8)], ["lost user 7", "gained"], 1],
  ["keeps a loss I took back with a new score", [score(ME, "2026-12-20T10:00:00Z"), score(7)], ["lost user 7", "gained"], 1],
  ["keeps a loss that still stands", [score(7), score(ME, "2025-10-08T13:54:49Z")], ["lost user 7"], 0],
])("%s", (_label, board, expected, first) => {
  loseTo(OLD);
  applyCountryCheck(1, board, true);
  expect(events()).toEqual(expected);
  expect(state().first).toBe(first);
});

it("queues the doubtful losses for a re-check, once", () => {
  const upgrade = () => migrate(getDb());
  const fromOldVersion = () => getDb().exec("DELETE FROM sync_state WHERE key = 'country_losses_requeued'");
  loseTo("2026-12-18T20:00:00Z"); // a fresh score: an ordinary snipe
  fromOldVersion();
  upgrade();
  expect(state().checked).not.toBeNull();
  getDb().exec("DELETE FROM country_events");
  loseTo(OLD);
  upgrade(); // already done on this database
  expect(state().checked).not.toBeNull();
  fromOldVersion();
  upgrade();
  expect(state().checked).toBeNull();
});

it("stretches the re-check delay with the number held, between 3 and 30 days", () => {
  expect(recheckHours(0, 150)).toBe(72);
  expect(recheckHours(25_000, 150)).toBe(167);
  expect(recheckHours(1_000_000, 150)).toBe(720);
});

it("requeues a held #1 once its check is older than the delay", () => {
  const checkedDaysAgo = (d: number) =>
    getDb().prepare("UPDATE beatmap_user SET country_checked_at = datetime('now', ?)").run(`-${d} days`);
  checkedDaysAgo(2);
  requeueCountryChecks();
  expect(state().checked).not.toBeNull();
  checkedDaysAgo(4);
  requeueCountryChecks();
  expect(state().checked).toBeNull();
});

it("lifts the pause even while the paused sweep is still winding down", async () => {
  pauseCountrySweep();
  running.country = true;
  await runCountrySweep(true);
  running.country = false;
  expect(isCountryPaused()).toBe(false);
});
