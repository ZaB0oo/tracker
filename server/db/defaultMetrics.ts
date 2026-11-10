/** The metrics a new install starts with. */
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_MAP_CONDS, DEFAULT_SCORE_CONDS, type MetricParams } from "../logic/metrics.js";

/** Seed the default metrics once (Clears, any FC, Ranked score). */
export function seedDefaultMetrics(d: DatabaseSync): void {
  // "Profile pp" default (added later): seeded once, on old and new DBs alike.
  const ppSeeded = d
    .prepare("SELECT value FROM sync_state WHERE key = 'metrics_seeded_pp'")
    .get();
  if (!ppSeeded) {
    const order =
      (d.prepare("SELECT COALESCE(MAX(sort_order), 0) m FROM metrics").get() as {
        m: number;
      }).m + 1;
    d.prepare("INSERT INTO metrics (name, params, sort_order) VALUES (?, ?, ?)").run(
      "Profile pp",
      JSON.stringify({
        kind: "pp",
        score: DEFAULT_SCORE_CONDS,
        map: DEFAULT_MAP_CONDS,
        progressMode: "milestone",
        step: 500,
        showEvolution: true,
      }),
      order
    );
    d.prepare(
      "INSERT OR REPLACE INTO sync_state(key, value) VALUES('metrics_seeded_pp', '1')"
    ).run();
  }

  const seeded = d
    .prepare("SELECT value FROM sync_state WHERE key = 'metrics_seeded'")
    .get();
  if (seeded) return;
  const mk = (over: Partial<MetricParams>): string =>
    JSON.stringify({
      kind: "count",
      score: DEFAULT_SCORE_CONDS,
      map: DEFAULT_MAP_CONDS,
      progressMode: "milestone",
      step: 1000,
      showEvolution: true,
      ...over,
    } satisfies MetricParams);
  const defaults: [string, string][] = [
    ["Clears", mk({ progressMode: "total" })],
    ["Full combos", mk({ score: { ...DEFAULT_SCORE_CONDS, fc: "any" }, progressMode: "total" })],
    ["Ranked score", mk({ kind: "ranked_score", step: 10_000_000_000 })],
  ];
  const ins = d.prepare(
    "INSERT INTO metrics (name, params, sort_order) VALUES (?, ?, ?)"
  );
  d.exec("BEGIN");
  defaults.forEach(([name, params], i) => ins.run(name, params, i));
  d.prepare(
    "INSERT OR REPLACE INTO sync_state(key, value) VALUES('metrics_seeded', '1')"
  ).run();
  d.exec("COMMIT");
}
