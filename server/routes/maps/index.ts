/** The Maps tab: the table and its filters, one map's detail, the collection export. */
import { Router } from "express";
import { collectionRouter } from "./collection.js";
import { mapDetailRouter } from "./mapDetail.js";
import { tableRouter } from "./table.js";

export const mapsRouter = Router();
mapsRouter.use(tableRouter, mapDetailRouter, collectionRouter);
