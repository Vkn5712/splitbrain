import assert from "node:assert/strict";
import { test } from "node:test";

import { ALL_RULES, type RuleName } from "../src/raft/types.ts";
import { play, scenarioFor, shrink } from "../src/sim/fuzz.ts";

const HISTORIES = Number(process.env.HISTORIES ?? 1500);
const FIRST_SEED = Number(process.env.FIRST_SEED ?? 1);

test(`the database survives ${HISTORIES} random histories`, () => {
  let crashes = 0, elections = 0, operations = 0;
  for (let seed = FIRST_SEED; seed < FIRST_SEED + HISTORIES; seed++) {
    const { violation, world } = play(scenarioFor(seed));
    assert.equal(violation, null, `seed ${seed}: ${violation?.text}`);
    crashes += world.stats.crashes;
    elections += world.stats.elections;
    operations += world.history.length;
  }
  // Guards against a fuzzer that has quietly stopped doing anything.
  assert.ok(crashes > HISTORIES && elections > HISTORIES && operations > HISTORIES * 20, JSON.stringify({ crashes, elections, operations }));
});

test("a scenario replays exactly", () => {
  for (const seed of [3, 14, 159]) {
    const [a, b] = [1, 2].map(() => {
      const { world } = play(scenarioFor(seed), { record: true });
      return JSON.stringify([world.stats, world.events, world.history]);
    });
    assert.equal(a, b);
  }
});

test("watching a scenario does not change it", () => {
  for (const seed of [2, 71, 828]) {
    const [seen, unseen] = [true, false].map((record) => play(scenarioFor(seed), { record }).world);
    assert.deepEqual(seen!.history, unseen!.history);
  }
});

for (const rule of Object.keys(ALL_RULES) as RuleName[]) {
  test(`switching off ${rule} is noticed, and shrinks to something smaller that still fails`, () => {
    for (let seed = 1; seed <= 6000; seed++) {
      const found = scenarioFor(seed, { [rule]: false });
      const { violation } = play(found);
      if (!violation) continue;
      assert.equal(play({ ...found, rules: {} }).violation, null, "the same history has to be fine with the rule on");
      const small = shrink(found, violation.kind);
      assert.equal(play(small).violation?.kind, violation.kind);
      assert.ok(small.faults.length <= found.faults.length && small.clients <= found.clients);
      return;
    }
    assert.fail("never noticed");
  });
}
