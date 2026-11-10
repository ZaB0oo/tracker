/** The dashboard's read endpoints, one file per panel family. */
import { Router } from "express";
import { dailyRouter } from "./daily.js";
import { overlayRouter } from "./overlay.js";
import { recordsRouter } from "./records.js";
import { scatterRouter } from "./scatter.js";
import { scoreCurveRouter } from "./scoreCurve.js";
import { snapshotRouter } from "./snapshot.js";
import { summaryRouter } from "./summary.js";
import { timelineRouter } from "./timeline.js";

export const dashboardRouter = Router();
dashboardRouter.use(
  summaryRouter,
  scoreCurveRouter,
  dailyRouter,
  timelineRouter,
  snapshotRouter,
  recordsRouter,
  scatterRouter,
  overlayRouter
);
