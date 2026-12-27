import assert from "node:assert/strict";
import { test } from "node:test";

import { checkLinearizable, type Observed } from "../src/check/linearizable.ts";
import { step, type Op, type Value } from "../src/kv/machine.ts";
import { Rng } from "../src/sim/rng.ts";
import { explain } from "../src/sim/world.ts";

let id = 0;
const put = (value: Value): Op => ({ kind: "put", key: "x", value });
const get: Op = { kind: "get", key: "x" };
const saw = (client: string, start: number, end: number, op: Op, value: Value | null, ok = true): Observed =>
  ({ id: id++, client, op, start, end, result: { ok, value } });
const noAnswer = (client: string, start: number, op: Op): Observed => ({ id: id++, client, op, start, end: Infinity, result: null });

test("overlapping operations may take effect in either order", () => {
  for (const value of [1, 2]) {
    assert.ok(checkLinearizable([saw("A", 0, 10, put(1), 1), saw("B", 0, 10, put(2), 2), saw("C", 20, 30, get, value)]).ok);
  }
});

test("a read of a value that has already been replaced is caught and explained", () => {
  const v = checkLinearizable([saw("client A", 0, 10, put(1), 1), saw("client A", 20, 30, put(2), 2), saw("client B", 40, 50, get, 1)]);
  assert.ok(!v.ok);
  assert.equal(explain(v), "Client B read x and got 1, but it should have been 2.");
});

test("once one client has seen a new value, nobody may see the old one", () => {
  const w = saw("A", 0, 100, put(2), 2);
  assert.ok(checkLinearizable([w, saw("B", 10, 20, get, null), saw("C", 30, 40, get, 2)]).ok);
  assert.ok(!checkLinearizable([w, saw("B", 10, 20, get, 2), saw("C", 30, 40, get, null)]).ok);
});

test("a write with no answer may have happened, or not, but not both in turn", () => {
  const w = noAnswer("A", 0, put(1));
  assert.ok(checkLinearizable([w, saw("B", 10, 20, get, 1)]).ok);
  assert.ok(checkLinearizable([w, saw("B", 10, 20, get, null)]).ok);
  assert.ok(checkLinearizable([w, saw("B", 10, 20, get, null), saw("B", 30, 40, get, 1)]).ok);
  assert.ok(!checkLinearizable([w, saw("B", 10, 20, get, 1), saw("B", 30, 40, get, null)]).ok);
});

/** Tries every order there is. Hopeless beyond a few operations, but obviously right. */
function bruteForce(history: Observed[]): boolean {
  const go = (left: Observed[], state: Value | null): boolean => {
    if (left.every((o) => !o.result)) return true;
    const firstReturn = Math.min(...left.map((o) => o.end));
    return left.some((o) => {
      if (o.start > firstReturn) return false;
      const { next, result } = step(state, o.op);
      if (o.result && (o.result.ok !== result.ok || o.result.value !== result.value)) return false;
      return go(left.filter((x) => x !== o), next);
    });
  };
  return go(history, null);
}

/** Answers that some order really would give, and then, half of the time, one answer changed. */
function randomHistory(rng: Rng): Observed[] {
  const planned = Array.from({ length: rng.int(2, 6) }, () => {
    const start = rng.int(0, 20);
    const end = start + rng.int(1, 12);
    const op = rng.pick<Op>([get, get, put(1), put(2), { kind: "add", key: "x", by: 1 }, { kind: "cas", key: "x", from: 1, to: 2 }, { kind: "del", key: "x" }]);
    return { op, start, end, takesEffect: start + rng.next() * (end - start) };
  }).sort((a, b) => a.takesEffect - b.takesEffect);
  let state: Value | null = null;
  const history = planned.map(({ op, start, end }) => {
    const { next, result } = step(state, op);
    state = next;
    return rng.chance(0.15) ? noAnswer("A", start, op) : saw("A", start, end, op, result.value, result.ok);
  });
  const o = rng.pick(history);
  if (o.result && rng.chance(0.5)) o.result = { ok: rng.chance(0.8), value: rng.pick([null, 1, 2, 3]) };
  return history;
}

test("the checker agrees with trying every order, on 20,000 small random histories", () => {
  const rng = new Rng(1, "histories");
  const count = { yes: 0, no: 0 };
  for (let i = 0; i < 20_000; i++) {
    const history = randomHistory(rng);
    const expected = bruteForce(history);
    count[expected ? "yes" : "no"]++;
    assert.equal(checkLinearizable(history).ok, expected, JSON.stringify(history));
  }
  assert.ok(count.yes > 1000 && count.no > 1000, JSON.stringify(count));   // the test means little if all go one way
});
