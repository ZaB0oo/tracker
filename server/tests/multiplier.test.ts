import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  findStaleMultipliers,
  multiplierFor,
  type MultiplierIndex,
} from "../logic/modMultiplier.js";

// vitest's resolver does not know the node:sqlite builtin yet: load it
// through Node directly (same as twins.test.ts)
const { DatabaseSync: Db } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (p: string) => DatabaseSync;
};

const idx = (
  byCombo: [string, number][] = [],
  bySingle: [string, number][] = []
): MultiplierIndex => ({
  byCombo: new Map(byCombo),
  bySingle: new Map(bySingle),
});

const j = (v: unknown) => JSON.stringify(v);

describe("multiplierFor", () => {
  it("the direct API value always wins", () => {
    expect(multiplierFor(j([{ acronym: "DT" }]), idx(), 1.2345)).toBe(1.2345);
  });

  it("no mods = 1.00 by definition", () => {
    expect(multiplierFor("[]", idx())).toBe(1);
    expect(multiplierFor("not json", idx())).toBe(1);
  });

  it("exact combination first, keyed by the stored JSON", () => {
    const mods = j([{ acronym: "DT", settings: { speed_change: 1.35 } }]);
    expect(multiplierFor(mods, idx([[mods, 1.17]]))).toBe(1.17);
  });

  it("falls back to the product of plain single-mod values", () => {
    const mods = j([{ acronym: "DT" }, { acronym: "HD" }]);
    expect(
      multiplierFor(mods, idx([], [["DT", 1.2], ["HD", 1.05]]))
    ).toBe(1.26);
  });

  it("never guesses: unknown single, or any mod with settings", () => {
    expect(
      multiplierFor(j([{ acronym: "DT" }]), idx([], [["HD", 1.05]]))
    ).toBeNull();
    expect(
      multiplierFor(
        j([{ acronym: "DT", settings: { speed_change: 1.35 } }]),
        idx([], [["DT", 1.2]])
      )
    ).toBeNull();
  });
});

describe("findStaleMultipliers", () => {
  const run = (rows: [number, string, number, number | null][]) => {
    const db = new Db(":memory:");
    db.exec(
      "CREATE TABLE scores (id INTEGER PRIMARY KEY, beatmap_id INTEGER, ruleset INTEGER, mods TEXT, total_score INTEGER, nomod_score INTEGER)"
    );
    const ins = db.prepare("INSERT INTO scores VALUES (?, 7, 0, ?, ?, ?)");
    for (const r of rows) ins.run(...r);
    return findStaleMultipliers(db).map((s) => s.id);
  };

  it("flags only the score away from its combination's median", () => {
    const hrdt = j([{ acronym: "HR" }, { acronym: "DT", settings: { speed_change: 2 } }]);
    expect(
      run([
        [1, hrdt, 1580500, 1000000],
        [2, hrdt, 1580000, 1000000],
        [3, hrdt, 1272000, 1000000], // not recomputed yet
        [4, j([{ acronym: "DT" }]), 1200000, 1000000], // other combination
        [5, hrdt, 900000, null], // nothing to divide by
      ])
    ).toEqual([3]);
  });

  it("leaves a noisy but constant combination alone", () => {
    const dt = j([{ acronym: "DT" }]);
    expect(
      run([
        [1, dt, 1200000, 1000000],
        [2, dt, 1201000, 1000000],
      ])
    ).toEqual([]);
  });
});
