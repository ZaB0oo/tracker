/** The sync endpoints: controls of the sync bar, maintenance actions of the settings, manual imports. */
import { Router } from "express";
import { controlRouter } from "./control.js";
import { debugRouter } from "./debug.js";
import { importsRouter } from "./imports.js";
import { maintenanceRouter } from "./maintenance.js";

export const syncRouter = Router();
syncRouter.use(controlRouter, maintenanceRouter, importsRouter, debugRouter);
