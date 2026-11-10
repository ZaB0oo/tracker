/** API router: one module per domain, all mounted under /api. */
import { Router } from "express";
import { authRouter } from "./routes/auth.js";
import { dashboardRouter } from "./routes/dashboard/index.js";
import { historyRouter } from "./routes/history.js";
import { lazerRouter } from "./routes/lazer.js";
import { mapsRouter } from "./routes/maps/index.js";
import { metricsRouter } from "./routes/metrics.js";
import { packsRouter } from "./routes/packs.js";
import { sessionsRouter } from "./routes/sessions.js";
import { settingsRouter } from "./routes/settings.js";
import { syncRouter } from "./routes/sync/index.js";
import { versionRouter } from "./routes/version.js";

export const router = Router();
router.use(mapsRouter);
router.use(lazerRouter);
router.use(dashboardRouter);
router.use(sessionsRouter);
router.use(metricsRouter);
router.use(packsRouter);
router.use(historyRouter);
router.use(settingsRouter);
router.use(authRouter);
router.use(syncRouter);
router.use(versionRouter);
