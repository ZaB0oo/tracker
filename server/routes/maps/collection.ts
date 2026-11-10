/** Export of the filtered maps as an osu! collection file. */
import { Router } from "express";
import { getDb } from "../../db/db.js";
import { parseRulesetParam } from "../../logic/rulesets.js";
import { ensureMissingFresh } from "../../logic/scoreSql.js";
import { getBeatmapsByIds } from "../../osu/api.js";
import { buildFilters } from "./filters.js";

export const collectionRouter = Router();

/** osu! binary "string": 0x0b marker + ULEB128 length + UTF-8 bytes. */
function osuString(s: string): Buffer {
  const utf8 = Buffer.from(s, "utf8");
  const len: number[] = [];
  let n = utf8.length;
  do {
    let b = n & 0x7f;
    n >>= 7;
    if (n > 0) b |= 0x80;
    len.push(b);
  } while (n > 0);
  return Buffer.concat([Buffer.from([0x0b, ...len]), utf8]);
}

/**
 * Builds a legacy collection.db buffer with one collection containing every
 * map matching the given /table filters. Maps are keyed by the .osu MD5
 * (beatmaps.checksum): missing checksums are fetched inline (50/req) up to a
 * cap, beyond that, the background enrichment fills them and the user
 * retries. Shared by the file export and the direct lazer import.
 */
export async function buildCollectionDb(
  q: Record<string, string | undefined>
): Promise<
  | {
      buffer: Buffer;
      name: string;
      mapCount: number;
      /** md5 -> beatmap id, lets the lazer importer remap outdated local maps */
      md5ToId: Record<string, number>;
    }
  | { error: string; status: number }
> {
  ensureMissingFresh();
  const db = getDb();
  const mode = q.mode === "classic" ? "classic" : "lazer";
  const missingSql = `COALESCE(u.missing_${mode}, 0)`;
  const { where, params } = buildFilters(db, q, missingSql);

  const rows = db
    .prepare(
      `SELECT b.id, b.checksum
       FROM beatmaps b
       JOIN beatmapsets st ON st.id = b.beatmapset_id
       LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = ${parseRulesetParam(q.ruleset)}
       LEFT JOIN convert_attrs ca ON ca.beatmap_id = b.id AND ca.ruleset = ${parseRulesetParam(q.ruleset)} AND b.ruleset != ${parseRulesetParam(q.ruleset)}
       LEFT JOIN scores s ON s.id = u.best_lazer_score_id
       WHERE ${where.join(" AND ")}`
    )
    .all(params) as { id: number; checksum: string | null }[];
  if (rows.length === 0)
    return { error: "no map matches these filters", status: 400 };

  // fetch missing checksums inline (bounded so the request stays reasonable)
  const missing = rows.filter((r) => !r.checksum).map((r) => r.id);
  const CAP = 3000; // 60 requests ≈ 1 min at the polite rate
  if (missing.length > CAP)
    return {
      status: 400,
      error:
        `${missing.length} maps still lack their MD5 checksum (cap ${CAP} per export). ` +
        "The background enrichment is filling them in: retry later or narrow the filters.",
    };
  const md5ById = new Map(rows.filter((r) => r.checksum).map((r) => [r.id, r.checksum!]));
  const setChecksum = db.prepare("UPDATE beatmaps SET checksum = ? WHERE id = ?");
  for (let i = 0; i < missing.length; i += 50) {
    const batch = missing.slice(i, i + 50);
    try {
      const maps = await getBeatmapsByIds(batch, "high");
      for (const m of maps) {
        if (m.checksum) {
          md5ById.set(m.id, m.checksum);
          setChecksum.run(m.checksum, m.id);
        }
      }
    } catch (e) {
      return { error: `checksum fetch failed: ${String(e)}`, status: 502 };
    }
  }

  const md5s = rows.map((r) => md5ById.get(r.id)).filter((x): x is string => Boolean(x));
  const name = String(q.name ?? "osu!completionist").slice(0, 120) || "osu!completionist";
  const header = Buffer.alloc(8);
  header.writeInt32LE(20220101, 0); // osu! version stamp (format is stable)
  header.writeInt32LE(1, 4); // one collection
  const count = Buffer.alloc(4);
  count.writeInt32LE(md5s.length, 0);
  const buffer = Buffer.concat([header, osuString(name), count, ...md5s.map(osuString)]);
  const md5ToId: Record<string, number> = {};
  for (const [id, md5] of md5ById) md5ToId[md5.toLowerCase()] = id;
  return { buffer, name, mapCount: md5s.length, md5ToId };
}

/**
 * GET /api/export-collection?name=...&<same filters as /table>
 * Downloads the collection.db (importable into osu!lazer via the direct
 * import endpoint below, or any external collection tool).
 */
collectionRouter.get("/export-collection", async (req, res) => {
  // async handler: Express 4 does not catch async throws, without this the
  // request would hang forever instead of answering 500
  try {
    const built = await buildCollectionDb(req.query as Record<string, string | undefined>);
    if ("error" in built)
      return res.status(built.status).json({ ok: false, error: built.error });

    const safe = built.name.replace(/[^\w\- ]+/g, "_");
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="${safe}.db"`);
    res.send(built.buffer);
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
});
