/**
 * Server entry point: opens the database, repairs what older versions left
 * behind, serves the API and the web UI, then starts the background tasks.
 */
import { createApp } from "./app.js";
import { applyOAuthOverrides, config } from "./config.js";
import { closeDb, getDb, getState } from "./db/db.js";
import { cleanupPreLeaderboardScores, repairBestPointers, repairZeroComboFc } from "./logic/repo.js";
import { getCurrentRpm } from "./osu/api.js";
import { startPpBackfill } from "./osu/ppFill.js";
import { startSrBackfill } from "./osu/srFill.js";
import { startPolling } from "./sync/poll.js";
import { startCatalogRefresh } from "./sync/scheduler.js";

// Node kills the process on any unhandled promise rejection: one failing
// background task (backfill resume, sweep kick-off, …) must not take the
// whole tracker down with it. Log and keep serving. Same for synchronous
// throws in timer callbacks (a transient SQLITE_BUSY in the poll tick used to
// kill the server, and the desktop app quit with it).
process.on("unhandledRejection", (e) => {
  console.error("[server] unhandled rejection:", e);
});
process.on("uncaughtException", (e) => {
  console.error("[server] uncaught exception:", e);
});

const app = createApp();

// Opens the file: applies a staged import (Settings → Import database), creates
// the schema on first launch and runs the migrations.
getDb();
runStartupRepairs();
listenForDesktopShutdown();

// OAuth settings saved from the UI (take priority over .env)
applyOAuthOverrides({
  clientId: getState("oauth_client_id"),
  clientSecret: getState("oauth_client_secret"),
  userId: Number(getState("oauth_user_id")) || null,
});

// Loopback by default: the API has no authentication, and exposing it to the
// LAN exposes the whole database (and CSRF-able maintenance actions). Set
// HOST=0.0.0.0 explicitly to serve other devices (e.g. OBS on another PC).
const HOST = process.env.HOST ?? "127.0.0.1";
const server = app.listen(config.port, HOST, () => {
  console.log(`[server] http://localhost:${config.port}`);
  if (config.hasCredentials) {
    console.log(
      `[server] user osu!: ${config.osuUserId}, rate limit: ${getCurrentRpm()} req/min`
    );
    console.log(
      `[sync] polling every ${config.pollIntervalSeconds}s. ` +
        `Start the initial sync from the UI or: curl -X POST http://localhost:${config.port}/api/sync/start`
    );
  } else {
    // First launch without .env: the server must still boot so the UI can be
    // used to enter the credentials (Settings menu). Sync stays dormant.
    console.log(
      `[server] no osu! credentials yet: open http://localhost:${config.port} ` +
        `and fill them in the Settings menu (or copy .env.example to .env). ` +
        `Syncing starts as soon as they are set.`
    );
  }
  startPolling();
  startCatalogRefresh();
  startPpBackfill();
  startSrBackfill();
});
server.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EADDRINUSE") {
    // The desktop app keeps its own server on the same port (tray!): without
    // this, the dev web UI silently proxies to the OTHER instance and its
    // database, very confusing. Fail loudly instead.
    console.error(
      `[server] port ${config.port} is already in use: another osu!completionist ` +
        "is running (check the tray icon of the desktop app, or an old dev " +
        "server). Close it, or you will be looking at ITS database through this UI."
    );
    process.exit(1);
  }
  throw e;
});

/** One-shot and idempotent repairs of what older versions stored. No-ops when clean. */
function runStartupRepairs(): void {
  // scores osu! does not honor (played while the map had no leaderboard)
  const cleaned = cleanupPreLeaderboardScores();
  if (cleaned.deleted > 0)
    console.log(
      `[db] cleanup: ${cleaned.deleted} pre-leaderboard score(s) removed on ${cleaned.maps} map(s)`
    );
  // phantom perfect FCs minted by the max_combo = 0 sentinel
  const fcFix = repairZeroComboFc();
  if (fcFix.scores > 0)
    console.log(
      `[db] repair: fc_state of ${fcFix.scores} score(s) on ${fcFix.maps} map(s) without a combo reference recomputed`
    );
  // best pointers re-selected on the standardised score
  const bestFix = repairBestPointers();
  if (bestFix > 0) console.log(`[db] repair: best pointer of ${bestFix} map(s) re-selected`);
}

/**
 * Desktop shell shutdown: checkpoint and close the database before exiting,
 * so the -wal/-shm files do not linger (utilityProcess message channel).
 */
function listenForDesktopShutdown(): void {
  const parentPort = (
    process as unknown as {
      parentPort?: { on(ev: "message", cb: (e: { data: unknown }) => void): void };
    }
  ).parentPort;
  parentPort?.on("message", (e) => {
    if ((e.data as { type?: string } | null)?.type !== "shutdown") return;
    closeDb();
    process.exit(0);
  });
}
