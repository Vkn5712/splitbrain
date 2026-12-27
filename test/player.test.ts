import assert from "node:assert/strict";
import { test } from "node:test";

import { fromHash, toHash, type Shared } from "../src/web/link.ts";
import { Player } from "../src/web/player.ts";
import { scenarioFor } from "../src/sim/fuzz.ts";

const session = () => new Player({
  seed: 7, nodes: 5, clients: 2, workUntil: Infinity, latency: [28, 52], electionMs: 300, heartbeatMs: 100, clientTimeout: 600,
}, { rate: 1000 });
const facts = (p: Player) => JSON.stringify([p.now, p.world.stats, p.world.events, p.world.history]);

/** Plays in uneven frames, as a browser does, with a visitor interfering. */
function visit(p: Player): void {
  p.playing = true;
  for (let i = 0; i < 400; i++) {
    if (i === 60) p.act({ kind: "crash", node: "leader" });
    if (i === 140) p.act({ kind: "split", side: [1, 2] });
    if (i === 200) p.act({ kind: "write", client: "you", op: { kind: "put", key: "x", value: "mine" } });
    if (i === 260) { p.act({ kind: "heal" }); for (const n of p.world.nodes) if (!n.up) p.act({ kind: "restart", node: n.id }); }
    p.advance(10 + (i % 7) * 3.7);
  }
}

test("a session made by hand replays exactly, from the start and after going back", () => {
  const live = session();
  visit(live);
  assert.ok(live.world.events.length > 5);
  const again = new Player(live.config, { actions: live.actions });
  again.seek(live.now);
  assert.equal(facts(again), facts(live));

  const { now } = live;
  const before = facts(live);
  live.seek(now / 3);
  assert.ok(live.now < now);
  live.seek(now);
  assert.equal(facts(live), before);
});

test("acting after going back drops the old future", () => {
  const p = session();
  visit(p);
  const [first, second] = p.actions;
  p.seek(second!.at - 1);
  p.act({ kind: "loss", rate: 0.3 });
  assert.deepEqual(p.actions.map((a) => a.kind), [first!.kind, "loss"]);
  assert.ok(!p.world.events.some((e) => e.text.startsWith("Network split")));
});

test("links survive the trip, and a bad one is refused", () => {
  const p = session();
  visit(p);
  const shared: Shared = { kind: "session", seed: 7, at: Math.round(p.now), actions: p.actions };
  assert.deepEqual(fromHash(toHash(shared)), shared);
  const finding: Shared = { kind: "finding", rule: "majority", scenario: scenarioFor(5, { majority: false }), end: 900, text: "It broke.", from: 12 };
  assert.deepEqual(fromHash(toHash(finding)), finding);

  const bad: unknown[] = [
    null, 7, {}, { ...shared, seed: "7" }, { ...shared, at: 1e12 }, { ...shared, actions: [{ at: 1, kind: "crash", node: 99 }] },
    { ...shared, actions: [{ at: 1, kind: "explode" }] }, { ...shared, actions: Array(301).fill({ at: 1, kind: "heal" }) },
    { ...shared, actions: [{ at: 1, kind: "write", client: "you", op: { kind: "put", key: "x", value: { a: 1 } } }] },
    { ...finding, rule: "constructor" }, { ...finding, scenario: { ...finding.scenario, nodes: 1e9 } }, { ...finding, scenario: undefined },
  ];
  for (const b of bad) assert.equal(fromHash(toHash(b as Shared)), null, JSON.stringify(b)?.slice(0, 80));
  for (const h of ["", "#ledger", "#run=", "#run=%%%", "#run=abc"]) assert.equal(fromHash(h), null);
});
