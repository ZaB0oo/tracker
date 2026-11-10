/** The filters of the Maps table, as a SQL WHERE clause. Shared with the collection export. */
import { getDb } from "../../db/db.js";
import { hitCountExpr, mapWhere, type MetricParams, scoreWhere } from "../../logic/metrics.js";
import { keysWhere, maniaKeysSql, parseRulesetParam, poolWhere } from "../../logic/rulesets.js";
import { PP_SQL } from "../../logic/score.js";
import { parseLengthSeconds, parseSearch, parseStatus } from "../../logic/searchQuery.js";

/**
 * Builds the shared WHERE clause + params for the table filters (also used by
 * the collection export). Aliases: b = beatmaps, st = sets, u = beatmap_user,
 * s = best score.
 */
export function buildFilters(
  db: ReturnType<typeof getDb>,
  q: Record<string, string | undefined>,
  missingSql: string
): { where: string[]; params: Record<string, string | number | null> } {
  const ruleset = parseRulesetParam(q.ruleset);
  // converts: per-mode SR / max combo from convert_attrs when fetched
  const SR = ruleset === 0 ? "b.star_rating" : "COALESCE(ca.star_rating, b.star_rating)";
  const COMBO = ruleset === 0 ? "b.max_combo" : "COALESCE(ca.max_combo, b.max_combo)";
  // defense in depth: never any graveyard/WIP diffs even if imported
  const where: string[] = [poolWhere(ruleset, q.pool), "b.status IN (1, 2, 4)"];
  const params: Record<string, string | number | null> = {};

  // mania key-count filter ("4,7,other")
  const keys = keysWhere(ruleset, q.keys);
  if (keys) where.push(keys);

  const num = (name: string, sql: string, cmp: string) => {
    if (q[name] != null && q[name] !== "") {
      where.push(`${sql} ${cmp} @${name}`);
      params[name] = Number(q[name]);
    }
  };

  if (q.played === "played") where.push("u.played = 1");
  if (q.played === "unplayed") where.push("(u.played IS NULL OR u.played = 0)");
  if (q.fcState) {
    const states = q.fcState.split(",").map(Number).filter((n) => !Number.isNaN(n));
    if (states.length) where.push(`s.fc_state IN (${states.join(",")})`);
  }
  if (q.grades) {
    const grades = q.grades.split(",").filter((g) => /^[A-Z]{1,3}$/.test(g));
    if (grades.length)
      where.push(`s.rank IN (${grades.map((g) => `'${g}'`).join(",")})`);
  }
  if (q.statuses) {
    const sts = q.statuses.split(",").map(Number).filter((n) => !Number.isNaN(n));
    if (sts.length) where.push(`b.status IN (${sts.join(",")})`);
  }
  if (q.mods) {
    // "contains the mod" filter on the best's mods JSON; NM = no mods
    // (CL alone still counts as nomod)
    for (const [i, m] of q.mods.split(",").entries()) {
      if (m.toUpperCase() === "NM") {
        where.push(
          `NOT EXISTS (SELECT 1 FROM json_each(s.mods) je WHERE json_extract(je.value,'$.acronym') <> 'CL')`
        );
        continue;
      }
      if (!/^[A-Z0-9]{2,3}$/i.test(m)) continue;
      where.push(`s.mods LIKE @mod${i}`);
      params[`mod${i}`] = `%"${m.toUpperCase()}"%`;
    }
  }
  // mania 1M club: at least one perfect 1,000,000 play on the map.
  // Mania-only concept: on another tab the filter is ignored instead of
  // silently emptying the table with a ruleset-3 EXISTS.
  if (q.oneMillion === "1" && ruleset === 3)
    where.push(`EXISTS (SELECT 1 FROM scores s2 WHERE s2.beatmap_id = b.id
      AND s2.ruleset = 3 AND s2.passed = 1
      AND COALESCE(s2.nomod_score, s2.total_score) = 1000000)`);
  if (q.countryFirst === "1") where.push("u.country_first = 1");
  // the snipe list: played maps whose country #1 I do NOT hold (maps the
  // sweep has not checked yet count as not held: they read 0 until proven)
  if (q.countryFirst === "0")
    where.push("u.played = 1 AND COALESCE(u.country_first, 0) = 0");
  // Global top filter: my exact position on the map's global leaderboard
  // (populated by the global tops sweep; any bound excludes unranked maps).
  num("globalTopMin", "u.global_rank", ">=");
  num("globalTopMax", "u.global_rank", "<=");
  // playback rate of the best (0.5x-2.0x): any bound implies a played map
  num("rateMin", "s.rate", ">=");
  num("rateMax", "s.rate", "<=");
  // Score of the best, in BOTH units: the mode toggle picks the displayed
  // column, filtering on the other one has to stay possible. Same expression
  // as that column, so what you filter is what you read. Any bound implies a
  // played map, s is NULL otherwise, and no comparison against NULL is true.
  const CLASSIC = "COALESCE(s.classic_total_score, s.total_score)";
  num("classicMin", CLASSIC, ">="); num("classicMax", CLASSIC, "<=");
  num("stdMin", "s.total_score", ">="); num("stdMax", "s.total_score", "<=");
  // mod multiplier of the best. Left NULL on the scores whose combination the
  // multiplier index could not resolve: a bound excludes those, like any other
  // score-derived statistic that was never determined.
  num("multMin", "s.mod_multiplier", ">="); num("multMax", "s.mod_multiplier", "<=");
  // pp of the best (official, or the local estimate when the API gave none)
  num("ppMin", PP_SQL, ">="); num("ppMax", PP_SQL, "<=");
  // Maps of one or more metrics (metricMissing=3 or metricMissing=3,7,9): maps
  // matching a metric's MAP conditions whose BEST score does not match its
  // SCORE conditions, the missing maps (leaderboard semantics, same rule as
  // the metric evaluation; the inner alias `s` shadows the outer best-score
  // join on purpose, scoreWhere targets the subquery row).
  //
  // Several ids = UNION: a map is listed as soon as it is left to do for AT
  // LEAST ONE of them ("what is left for these goals"). Each metric keeps its
  // own map conditions, pool and direction inside its own term, so mixing a
  // countdown with a normal metric works without the caller saying anything.
  if (q.metricMissing != null && q.metricMissing !== "") {
    const ids = q.metricMissing
      .split(",")
      .map((v) => Number(v.trim()))
      .filter((v) => Number.isInteger(v) && v > 0)
      .slice(0, 20); // a URL cannot turn into an unbounded query builder
    const terms: string[] = [];
    for (const id of ids) {
      const row = db.prepare("SELECT params FROM metrics WHERE id = ?").get(id) as
        | { params: string }
        | undefined;
      let p: MetricParams | null = null;
      try {
        if (row) p = JSON.parse(row.params) as MetricParams;
      } catch {
        p = null; // corrupt metric params: ignore this one
      }
      if (!p) continue;
      // interpolated into SQL below: coerce whatever the stored JSON says
      p = { ...p, ruleset: parseRulesetParam(p.ruleset) };
      // goal-mode countdown (invert): its "matching" maps are the played maps
      // whose best FAILS the goal, same inverted predicate as the evaluation
      const inv = p.kind === "count" && p.descending === true && p.invert === true;
      // A countdown metric counts DOWN, so what is left to do is the maps its
      // conditions SELECT, not the ones they miss. Derived here rather than
      // taken from the query: with several metrics the direction is per metric
      // (the legacy metricMatching=1 param still forces it, for old links).
      const matching =
        q.metricMatching === "1" ||
        (p.kind === "count" && p.descending === true);
      terms.push(
        `(${mapWhere(p.map, { ruleset: p.ruleset ?? 0, pool: p.pool, keys: p.keys })}
          AND ${matching ? "EXISTS" : "NOT EXISTS"} (SELECT 1 FROM scores s
            WHERE s.id = u.best_lazer_score_id AND ${scoreWhere(p.score, inv)}))`
      );
    }
    // every id was unknown/corrupt: filter on nothing rather than on everything
    if (ids.length > 0) where.push(terms.length ? `(${terms.join(" OR ")})` : "0");
  }
  // best's platform: native lazer (no legacy id) vs stable (converted)
  if (q.platform === "lazer") where.push("s.legacy_score_id IS NULL AND s.id IS NOT NULL");
  if (q.platform === "stable") where.push("s.legacy_score_id IS NOT NULL");
  if (q.setId != null && q.setId !== "") {
    where.push("b.beatmapset_id = @setId");
    params.setId = Number(q.setId);
  }
  if (q.q) {
    // osu!-style tokens (ar>9, status=r, keys=7, creator=…): constraints out
    // of the search box, exactly like the in-game search. Leftover = text.
    const { text, conds } = parseSearch(q.q);
    let ti = 0;
    for (const c of conds) {
      const OPS = ["=", "<", ">", "<=", ">="];
      if (!OPS.includes(c.op)) continue;
      const pn = `tok${ti++}`;
      switch (c.key) {
        case "star": case "ar": case "od": case "cs": case "hp":
        case "bpm": case "combo": case "length": {
          const expr = ({
            star: SR, ar: "b.ar", od: "b.od",
            cs: ruleset === 3 ? maniaKeysSql() : "b.cs", hp: "b.hp",
            bpm: "b.bpm", combo: COMBO, length: "b.total_length",
          } as Record<string, string>)[c.key];
          const v = c.key === "length" ? parseLengthSeconds(c.value) : Number(c.value);
          if (Number.isFinite(v)) {
            where.push(`${expr} ${c.op} @${pn}`);
            params[pn] = v;
          }
          break;
        }
        case "rate": {
          const v = Number(c.value);
          if (Number.isFinite(v)) {
            where.push(`s.rate ${c.op} @${pn}`);
            params[pn] = v;
          }
          break;
        }
        case "keys": {
          const v = Number(c.value);
          if (Number.isFinite(v)) {
            where.push(`${maniaKeysSql()} ${c.op} @${pn}`);
            params[pn] = v;
          }
          break;
        }
        case "status": {
          const v = parseStatus(c.value);
          if (v != null) where.push(`b.status = ${v}`);
          break;
        }
        case "year": {
          where.push(`CAST(strftime('%Y', st.ranked_date) AS INTEGER) ${c.op} @${pn}`);
          params[pn] = Number(c.value) || 0;
          break;
        }
        case "creator": case "artist": case "title": {
          const col = ({ creator: "st.creator", artist: "st.artist", title: "st.title" } as Record<string, string>)[c.key];
          where.push(`${col} LIKE @${pn}`);
          params[pn] = `%${c.value}%`;
          break;
        }
        case "pack": {
          // maps of an official pack, by tag (pack=S100), needs the pack
          // definitions imported (Dashboard → Packs)
          where.push(
            `EXISTS (SELECT 1 FROM pack_sets ps
              WHERE ps.beatmapset_id = b.beatmapset_id AND ps.tag = @${pn} COLLATE NOCASE)`
          );
          params[pn] = c.value;
          break;
        }
      }
    }
    if (text) {
      // a digits-only leftover is most likely a beatmap/beatmapset id: match
      // it directly too (titles made of digits still hit the LIKE branch)
      if (/^\d+$/.test(text)) {
        where.push(
          `(b.id = @textId OR b.beatmapset_id = @textId
            OR st.artist LIKE @text OR st.title LIKE @text
            OR st.creator LIKE @text OR b.version LIKE @text)`
        );
        params.textId = Number(text);
        params.text = `%${text}%`;
      } else {
        where.push(
          `(st.artist LIKE @text OR st.title LIKE @text OR st.creator LIKE @text OR b.version LIKE @text)`
        );
        params.text = `%${text}%`;
      }
    }
  }
  num("srMin", SR, ">="); num("srMax", SR, "<=");
  num("arMin", "b.ar", ">="); num("arMax", "b.ar", "<=");
  num("odMin", "b.od", ">="); num("odMax", "b.od", "<=");
  // in mania "CS" IS the key count: filter on the same expression the column
  // displays, so a convert is never matched on its std circle size
  const CS = ruleset === 3 ? maniaKeysSql() : "b.cs";
  num("csMin", CS, ">="); num("csMax", CS, "<=");
  num("hpMin", "b.hp", ">="); num("hpMax", "b.hp", "<=");
  num("lenMin", "b.total_length", ">="); num("lenMax", "b.total_length", "<=");
  // max combo: convert-aware like the column and the dashboard buckets
  num("comboMin", COMBO, ">="); num("comboMax", COMBO, "<=");
  num("bpmMin", "b.bpm", ">="); num("bpmMax", "b.bpm", "<=");
  num("yearMin", "CAST(strftime('%Y', st.ranked_date) AS INTEGER)", ">=");
  num("yearMax", "CAST(strftime('%Y', st.ranked_date) AS INTEGER)", "<=");
  // Full-date ranges (YYYY-MM-DD). Played dates target the best score, so a
  // played-date filter implicitly restricts to played maps.
  const date = (name: string, sql: string, cmp: string) => {
    const v = q[name];
    if (v && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
      where.push(`${sql} ${cmp} @${name}`);
      params[name] = v;
    }
  };
  date("rankedFrom", "date(st.ranked_date)", ">=");
  date("rankedTo", "date(st.ranked_date)", "<=");
  date("playedFrom", "date(s.ended_at)", ">=");
  date("playedTo", "date(s.ended_at)", "<=");
  num("accMin", "s.accuracy * 100", ">="); num("accMax", "s.accuracy * 100", "<=");
  // realistic missing, in the displayed unit (missing_classic / missing_lazer),
  // exactly like the Missing column. Unplayed maps carry their full prediction
  // here, so they DO match a lower bound, that is the point of the column.
  num("missingMin", missingSql, ">="); num("missingMax", missingSql, "<=");
  // Hit counts of the best score ({"miss":{"max":0},"ok":{"min":1}}), same
  // expressions as the metric conditions (hitCountExpr) so "1x100" means the
  // same thing in both places. hitCountExpr's COALESCE rightly turns an
  // absent key into 0 on a PLAYED map, but would invent a flawless play on an
  // unplayed one, hence the explicit played guard below.
  if (q.hits) {
    let h: Record<string, { min?: unknown; max?: unknown }> | null = null;
    try {
      const parsed: unknown = JSON.parse(q.hits);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        h = parsed as Record<string, { min?: unknown; max?: unknown }>;
    } catch {
      h = null; // hand-edited URL: ignore rather than 500
    }
    let bounded = false;
    for (const [key, r] of Object.entries(h ?? {})) {
      const expr = hitCountExpr(key);
      if (!expr || !r || typeof r !== "object") continue;
      for (const [bound, cmp] of [["min", ">="], ["max", "<="]] as const) {
        const v = Number(r[bound]);
        if (r[bound] === "" || r[bound] == null || !Number.isFinite(v)) continue;
        where.push(`${expr} ${cmp} ${Math.trunc(v)}`);
        bounded = true;
      }
    }
    // `s` is the best score, and refreshBest only ever picks among passed
    // scores, so this says "I have a pass here", exactly what the metric
    // conditions mean with their own `s.passed = 1`.
    if (bounded) where.push("s.id IS NOT NULL");
  }
  return { where, params };
}
