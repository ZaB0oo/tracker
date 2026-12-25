# Full Clear

A completion tracker for osu!. Unofficial: not affiliated with or endorsed by osu!.

Local desktop app that keeps your best score on every ranked, approved and loved difficulty of osu!, in all four modes, converts included. It gives you a sortable and filterable maps table, a completion dashboard, custom counters with milestones and charts, country #1 and global tops tracking and an OBS overlay. New scores show up a couple of minutes after you set them.

![Dashboard overview](docs/dashboard.png)

<details>
<summary>More screenshots: sessions, completion breakdowns, charts, packs, maps table, map details, custom metrics, history</summary>

![Sessions: every sitting with its gains, a chart of the plays and the score list](docs/sessions.png)

![Completion by star rating, rank year, length, max combo, AR, OD, CS and HP, on a past day with the time machine](docs/dashboard2.png)

![Median score by star rating, and accuracy by difficulty](docs/dashboard4.png)

![Official beatmap packs](docs/dashboard3.png)

![Maps table](docs/maps.png)

![Map details: every score you set on the map](docs/map.png)

![Custom metrics](docs/metrics.png)

![History: clears, country #1 events and the Resniped chip](docs/history.png)

</details>

## Rulesets

The four modes work the same way: own catalog, score import, country #1 and
global tops sweeps, metrics, history, dashboard and overlay. Each one also
counts the **converts**, the standard maps playable in it, and a selector switches
between all maps, its own maps or the converts only (mania adds 4K / 7K / other).

Enabling a mode in Settings only unlocks its views. Nothing hits the API until
you press its **Start initial sync**, and that first run takes days of polite
API budget: its own maps first, the converts behind. Starting another mode
also reads the standard catalog, since that is where its converts come from, but it
never fetches standard scores.

Per-mode rules come from the ppy/osu source: hit results, FC semantics, classic
score formulas (mania's classic IS the standardised score), grade rules (mania
SS without 100% accuracy), key counts, and per-mode star ratings for the
converts you played.

## Features

- **Maps table**: your best on every difficulty in the game. Sorting and filters run in SQL (grade, FC state, star rating, AR/OD/CS/HP, length, ranked and played dates, mods, score, global rank, free text), with presets and virtualised rows. Right-click a row to open the map details: every score you set on it in a sortable table, with the rate and the mod multiplier.
- **Realistic missing score**: a skill curve built from your own bests (median per 0.1★, isotonic regression) predicts what *you* can score on a map, instead of its theoretical max.
- **Custom metrics**: your own counters, like "FCs with HD on 4★+ maps from 2015" or "global top 8s in 6★+". Each one has its own scope (the mode's own maps or its converts, mania key counts, ranked/approved/loved) and its own conditions, checked against each map's best score, the same rule leaderboards use. You get a progress bar, completion per bucket in the dimension you pick (star rating, year, length, combo, AR/OD/CS/HP), milestone dates, an optional final goal and an evolution chart. A metric can also count down the maps still to fix (mods to replace, non-FC S ranks...): its progress is measured against the longest that list has ever been, not against every map in the game. Clears, Full combos and Ranked score come built in.
- **Country #1 tracking**: which of your scores are #1 on your country's leaderboard, gained/lost history with sniper names, the losses you took back marked as resniped, automatic re-checks. (Requires osu!supporter + connecting your account.)
- **Global tops tracking**: your exact position on every played map's global leaderboard, with top 1/8/15/25/50/100 counters on the dashboard, a sortable column, a range filter and a metric condition. The sweep is resumable, every new best is checked right away, and held top 100s are re-checked periodically.
- **Discord notifications**: up to five webhooks, each choosing what it receives: new bests (modded star rating, rate-adjusted map stats, hit counts, pp, cover art, your global rank when it is top 100, the player you sniped), metric milestones, lost country #1s and lost global tops.
- **Dashboard**: completion by status/star rating/year, grade and FC distributions, skill curve, accuracy by difficulty (zoomable, up to 10★), score sums (lazer / classic / optional [witherscore](https://github.com/ppy/osu/discussions/38224)).
- **History**: full clear log, country #1 events (filter the losses you took back or the ones still open) and global top tier changes.
- **Collection export**: turn any filter, a metric's missing maps included, into an osu! collection. Download the `.db`, or send it straight to osu!lazer in one click with [LazerCollectionImporter](https://github.com/ZaB0oo/LazerCollectionImporter) and `LAZER_IMPORTER_PATH`.
- **Heatmap and streaks**: a clears-per-day calendar with your current and record streaks. Click a day to see what you gained (clears, FCs, ranked score, grade changes) and the maps you played.
- **Time machine**: a slider that replays your account on any past day (clears, FCs, ranked score, country #1s), instantly and per mode.
- **Stream overlay**: browser source for OBS with live session gains.
- **Polite syncing**: 50 req/min at most against the osu! API (its limit is 60), resumable score import, daily catch-up of newly ranked/loved maps, held leaderboard positions re-checked every 3 to 30 days depending on how many you hold.

## Installation

Grab the installer for your OS from the **[latest release](https://github.com/ZaB0oo/tracker/releases/latest)**. No Node, no git, nothing else to install:

- **Windows**: `full-clear-Setup-x.y.z.exe` (one-click install)
- **macOS**: `full-clear-x.y.z-mac.dmg` (unsigned build: right-click → Open the first time)
- **Linux**: `full-clear-x.y.z.AppImage`

On first launch the app offers to **import an existing `tracker.db`**, which keeps everything: scores, catalog, metrics, settings, credentials. You can also start fresh. Then open **Settings** and fill in the **osu! OAuth** section: create an application at https://osu.ppy.sh/home/account/edit#oauth with the callback URL `http://localhost:3727/api/auth/callback`, paste the client id/secret and your user id. A step-by-step guide is built into the settings dialog.

Closing the window asks whether to keep the tracker running in the tray (polling, sweeps, Discord keep going) or to quit. Your answer can be remembered, and the tray menu changes it later. Data lives in your user profile (`%AppData%\osu-completionist` on Windows). Updates install themselves and offer a restart when they are ready; your database is never touched.

## Running from source (developers)

- **Node.js ≥ 22.13** (the DB uses `node:sqlite`, built into Node: no native compilation).

```bash
npm install
copy .env.example .env      # or fill the credentials later in the UI settings
npm run dev                 # API server (:3727) + UI (http://localhost:5173)
```

For a local production build on a single URL (http://localhost:3727): `npm run build && npm start`. On Windows, `start-tracker.bat` does it for you. The desktop shell itself: `npm run desktop` (dev) and `npm run dist:win` (build the installer locally). OAuth credentials from the UI are stored in the local DB and take priority over `.env`.

## First launch: initial sync

In the UI, click **"Start initial sync"** (or `curl -X POST http://localhost:3727/api/sync/start`). Three phases, all visible in the status bar:

1. **Catalog**: reads every ranked/approved/loved map from `/beatmapsets/search`. The search only returns ~10,000 results per query, so the app reads year by year and saves a cursor per year, which makes it resumable. Count 30 to 60 min.

   DMCA and delisted maps never show up in the search. Once the read is done, the app fetches them one by one from the list shipped in `server/db/seed-sets.json`, so a fresh install ends up with the full catalog on its own. That list says how many diffs each known set has in each mode (`{"v": 2, "sets": {"<set id>": <8 bits per mode>}}`), which is what lets it spend requests only on the modes you track and still notice a set that holds part of a mode's diffs. If something still looks off: `POST /api/sync/verify-year/<year>`, `POST /api/sync/import-set/<id>`, or the dump verification. Maintainers regenerate the list from a complete database with `npm run export-seed`.
2. **Map details**: `GET /beatmaps?ids[]=` by batches of 50 for max_combo (the FC reference and the combo filter), object counts (the classic score formula needs them) and the `.osu` MD5 checksum (used by the collection export). ~1 h for the whole game. It runs after the catalog is complete, so the map count on screen is already the final one while it works.
3. **Score import**: `GET /beatmaps/{id}/scores/users/{id}/all` for every diff you passed. The maps you played come first, listed by `users/{id}/beatmapsets/most_played` (100 per request). Every other map is then checked set by set with `users/{id}/beatmaps-passed`, and only the passed ones are fetched. Resumable at any time: pause and resume in the UI, or just kill the process, only the unchecked maps are redone. After a restart or an update it goes on by itself a minute later, unless that mode is paused. Maps with no score are marked "never played".

While all this runs, **polling** is already active: every minute, your scores from the last 24 h are fetched at top priority.

## New ranked/loved maps

Automatic, three mechanisms:

1. **Daily delta**: ~once a day, a scan of `/beatmapsets/search` sorted by rank date stops as soon as a full page is already known. New diffs are enriched, then their scores are imported right away. Manual trigger: `POST /api/sync/delta-now`.
2. **Via polling**: if you play a map missing from the catalog, it is fetched at high priority and added along with your score.
3. **Status changes** (e.g. graveyard → loved) are picked up by the delta and by the "Full catalog re-scan" (Maintenance menu), which also refreshes star ratings and DMCA flags.

## Country #1 tracking

Connect your osu! account from the sync bar (**supporter required**, country leaderboards are a supporter feature). The app then:

- sweeps the country leaderboard of every played map (1 request/map, resumable).
- re-checks each new score immediately after you set it.
- re-checks held #1s every 3 to 30 days (the more you hold, the longer the delay) to detect snipes, and logs gained/lost events with the sniper's name.
- marks each lost #1 you later took back as resniped in the history, where a chip filters the losses taken back or the ones still open.

The country is whatever your osu! profile says.

## Global tops tracking

Off by default: turn on "Track global tops" in Settings. The app then:

- sweeps every played map for your exact global leaderboard position (1 request/map, resumable, low priority, deferred while the score import runs; works without a connected account).
- checks the position of **every new best immediately**.
- re-checks held top-100 positions every 3 to 30 days (the more you hold, the longer the delay) to catch overtakes.

Positions are exact whatever their value (#4523 included); only the periodic re-checks are limited to held top-100s. To refresh everything else on demand, use "Re-check all global tops" in the Maintenance menu (re-queues every played map, resumable). Counters (top 1/8/15/25/50/100) appear on the dashboard once the sweep has run.

## Discord notifications

Add up to five channel **webhook URLs** in Settings, each with its own switches (new bests, milestones, country #1 lost, global top lost), and every new best gets posted as an embed: star rating with your mods, rate-adjusted BPM, length and map stats, hit counts, pp, mapset cover, your global rank when it is top 100, and the country #1 you took with the sniped player's name. First clears and improvements are batched per poll. Lost country #1s and lost global tops get their own post with the map cover. A test button checks the setup. The URL stays in the local database, and sending never blocks the sync.

## Rate limiting (osu!api terms of use)

One global queue, 50 req/min at most (the osu! limit is 60), evenly spaced. Polling comes before the score import, and 429 or 5xx answers back off exponentially (honoring `Retry-After`).

osu! counts the total number of requests, not just the rate, so the app keeps that total down: leaderboard sweeps are spaced further apart, and the delay before a held position is re-checked grows with the number you hold (3 to 30 days).

The score import runs on that same budget. The API only gives your scores on one beatmap at a time (`beatmaps/{id}/scores/users/{user}/all`), `users/{id}/scores/{type}` returns top-N lists, and the global `scores` feed cannot be filtered by user or beatmap and refuses old cursors, so each map you passed costs one request. The maps you never passed are skipped: osu! bills `beatmaps-passed` one request per set, about four times less than asking each map. A player with a few thousand passes has nearly all their scores within a couple of hours; someone who passed most of the game still needs a day or more. Scraping is not an option.

## Score model: what is stored and why

Every score is stored with **both systems** (modern `x-api-version` header):

- `total_score`: lazer standardised (~1M × mod multiplier + bonus).
- `classic_total_score`: lazer's "classic" display.
- The **best** on a map is the passed score with the highest standardised total (ties: the lowest score id). Classic follows the same order on a given map, except old Strict Tracking plays inflated by a since-fixed osu! bug, which is why the comparison is made on standardised.
- UI toggle "Classic / Standardised" (classic by default).
- Mod multipliers were rebalanced in **June 2026** and **every score recomputed server-side by osu!**, stable imports included: values returned by the API are already up to date. We never recompute a multiplier ourselves. Raw API payloads are kept (`raw`); `POST /api/sync/recompute` recomputes bests/FC states after a local logic change. **pp values come from the API**; scores on ranked maps that it leaves without one (unranked mod combinations) get a locally computed estimate, shown with a `~`. Loved maps give no pp and get none. After a pp rework, re-import every score to pick up the new values.

### FC states (FC column)

- **PFC**: perfect combo, from `legacy_perfect` for stable scores and `is_perfect_combo` for lazer, falling back to combo == map max_combo.
- **FC**: no miss and no break. For a **stable** no-miss score: dropping a slider end gives a 100 and removes exactly 1 combo, so FC iff `map_max_combo − score_combo ≤ number_of_100s`. Beyond that, certain slider break ⇒ non-FC. For a **lazer** no-miss score without `large_tick_miss`: FC.
- **non-FC**: `miss` > 0, `large_tick_miss` > 0, or missing combo unexplainable by slider ends (rule above).

### Star rating with mods

The rating shown for a play is computed from the map's `.osu` file with the
mods as they were set, settings included. The API cannot give this: it maps the
mods down to a legacy bitset before looking the value up, so DT at 1.2x answers
with the 1.5x rating and every setting is dropped. Files are downloaded once per
map and kept next to the database.

### Grades

D → SSH, with **silvers** (SH/SSH = HD/FL) counted separately. The API returns X/XH, the UI displays SS/SSH.

## Missing score: a documented approximation

- The **Missing** column depends on the display mode:
  - **Classic**: official lazer formula `classic = (n_objects² × 32.57 + 100000) × standardised / 1,000,000` (n_objects = circles + sliders + spinners) → theoretical max per map = `n_objects² × 32.57 + 100000`. Missing = skill-curve prediction minus your best, floored at 0.
  - **Standardised**: same, in standardised units. Spinner bonus ignored (< 0.1%).
  - Unplayed map = full prediction missing. The displayed % is relative to the map's prediction.
- **Witherscore** (optional, settings): implements the community proposal [ppy/osu#38224](https://github.com/ppy/osu/discussions/38224) as an alternative ranked-score display.

## Project structure

```
server/
  index.ts             # startup: database, repairs, HTTP server, background tasks
  app.ts               # the Express app: /api, then the built web UI
  config.ts            # .env, API constants
  guards.ts            # the API has no login: refuses DNS rebinding and cross-site writes
  db/
    schema.sql         # beatmapsets, beatmaps, scores, beatmap_user, metrics, sync_state
    db.ts              # node:sqlite connection, transactions, key/value state
    migrations.ts      # ordered steps bringing an older database up to date
    stagedImport.ts    # "Import database": swaps the uploaded file in at startup
    trackedRulesets.ts # which game modes are enabled and started
  osu/
    http.ts            # one rate limiter for the whole app, timeouts, retries
    rateLimiter.ts     # 60/min queue with 2 priorities + backoff (tested)
    auth.ts            # OAuth: app token and user token
    api.ts             # the API calls
    profile.ts         # the connected account's profile
    difficulty.ts      # star rating and pp of the mods played, computed here (tested)
    ppFill.ts          # background pp estimate for ranked scores the API leaves without one
    srFill.ts          # background star rating of every modded best
  logic/
    rulesets.ts        # per-mode rules: hit results, FC, classic score, pools (tested)
    score.ts           # mods, FC states, playback rate (tested)
    modMultiplier.ts   # mod multipliers learned from your own scores
    scoreSql.ts        # shared SQL expressions + skill curve
    metrics.ts         # custom metric conditions compiled to SQL (tested)
    metricEval.ts      # metric evaluation + versioned cache
    snapshot.ts        # time machine replay (tested)
    repo.ts            # score upserts + best pointers
  sync/
    scheduler.ts       # what runs when: maintenance pass, fast lanes, initial sync
    poll.ts            # new scores, immediate leaderboard checks, notifications
    backfill.ts        # resumable score import: played maps first, then the passed ones
    checks/            # country #1 and global position: requeue, fast lane, sweep
    catalog.ts         # API catalog enumeration + enrichment
    catalogTasks.ts    # catalog completion, daily delta, manual repairs
    status.ts          # what the sync bar shows: status, activity, errors
    dump*.ts           # catalog check against a data.ppy.sh dump
    packs.ts           # official beatmap packs
  notify/
    webhooks.ts        # Discord settings: webhooks, routing, template
    delivery.ts        # send queue, retries
    bestPosts.ts       # "new best" embeds and their late honors
    metricPosts.ts     # milestone posts
    lossPosts.ts       # "country #1 lost" and "global top lost"
  routes.ts            # router aggregator
  routes/
    dashboard/         # one file per dashboard endpoint
    maps/              # the Maps table, its filters, map detail, collection export
    sync/              # sync bar controls, maintenance actions, manual imports
    *.ts               # metrics, history, sessions, packs, settings, auth, version
web/src/
  api/                 # typed fetches, one file per domain
  dashboard/ maps/ metrics/ history/ settings/ sync/ overlay/   # one folder per screen
  ui/                  # shared components
  lib/                 # formatting, hooks, pure helpers (tested)
desktop/               # Electron shell: tray, first-launch DB import, auto-update
scripts/               # maintainer tools (seed list export)
.github/workflows/     # release CI: installers built on every version tag
```

Database: `./data/tracker.db` in source mode, `%AppData%\osu-completionist\data\tracker.db` in the desktop app (SQLite, WAL mode; tray menu → "Open the data folder"). A `beatmaps/` folder next to it holds the `.osu` files downloaded to rate the mods you played; deleting it only means downloading them again. Delete the database to start from scratch. One-click backup: settings menu → "Export database". That file holds your API keys, your osu! token and your Discord webhook, so keep it to yourself.

## Tests

```bash
npm test    # rate limiter, FC logic, mods, metrics, search, SQL/JS twins
```

## Known limits

- Legacy (ScoreV1) max score is not computed: it depends on map geometry, which would mean parsing `.osu` files.
- Polling only sees the **last 24 hours** (limit of the `recent` endpoint) and ignores fails. If the app was off longer while you played, run "Re-import all scores" in Settings > Maintenance.
- Country leaderboards require **osu!supporter**; without a connected account, country #1 features stay dormant.
- osu! has no push for new scores: they are found by polling. Your own new bests are checked right away, but a snipe by another player only shows at the next re-check of that map, 3 to 30 days later depending on how many you hold.
- The initial global tops sweep spends one request per played map on the shared 50 req/min budget, so it takes about a day on a full account; positions outside the held top-100s only refresh when you set a new best on the map or via "Re-check all global tops" in the Maintenance menu.
- In standard, the rating computed for your mods can sit slightly under the one the site shows: the difficulty calculator this uses has not caught up with the last star rating update yet. taiko, catch and mania match it. Only the displayed rating is concerned.
- Star ratings for the rate-changing ramps (Wind Up, Wind Down, Adaptive Speed) stay the map's own: the rate moves during the play, and the difficulty calculator works on a fixed one. lazer shows them the same way.
- `node:sqlite` prints an `ExperimentalWarning` at startup: harmless.
- A mode's dashboard needs two days of history before its time machine has anything to show.

## Credits

This project was entirely coded by AI, [Claude](https://claude.com) (Anthropic), directed and tested by [ZaBoo](https://osu.ppy.sh/users/13344661). Mode icons come from [osu-resources](https://github.com/ppy/osu-resources) (ppy). Every feature, fix and design decision was specified, reviewed and checked against a real completionist database.

