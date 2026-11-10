/** The Express application: API under /api, then the built web UI. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import express, { type RequestHandler } from "express";
import { apiGuard } from "./guards.js";
import { router } from "./routes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * gzip for the JSON payloads (the timeline alone is ~1 MB): plain node:zlib
 * instead of a middleware dependency, applied only above a size floor.
 */
const gzipJson: RequestHandler = (req, res, next) => {
  if (!/\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""))) return next();
  const json = res.json.bind(res);
  res.json = (body: unknown) => {
    const buf = Buffer.from(JSON.stringify(body));
    if (buf.length < 8192) return json(body);
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Vary", "Accept-Encoding");
    res.send(gzipSync(buf, { level: 6 }));
    return res;
  };
  next();
};

export function createApp(): express.Express {
  const app = express();
  app.use(express.json());
  // Host allowlist + cross-origin refusal on mutating requests (see guards.ts):
  // the API is unauthenticated, this is what keeps a web page out of it.
  app.use("/api", apiGuard);
  app.use("/api", gzipJson);
  app.use("/api", router);

  // In prod (npm run build && npm start) the server also serves the built frontend.
  const webDist = path.resolve(__dirname, "../../web/dist");
  if (fs.existsSync(webDist)) {
    app.use(express.static(webDist));
    app.get(/^(?!\/api).*/, (_req, res) => res.sendFile(path.join(webDist, "index.html")));
  }
  return app;
}
