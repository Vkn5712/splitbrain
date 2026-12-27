import type { Violation } from "../check/invariants.ts";
import type { Rules } from "../raft/types.ts";
import { Rng } from "./rng.ts";
import { World, type Fault, type Moment, type Target, type WorldConfig } from "./world.ts";

/** Everything needed to run one random history again. */
export type Scenario = {
  seed: number; nodes: number; clients: number; workUntil: number; maxOps: number;
  loss: number; duplicate: number; compactAfter: number; maxBatch: number; reads: number; latency: [number, number]; faults: Fault[]; rules: Partial<Rules>;
};

export type Outcome = { violation: Violation | null; world: World };

const SETTLE_MS = 5000;

/** Makes up a cluster, some clients and a run of bad luck from a seed. */
export function scenarioFor(seed: number, rules: Partial<Rules> = {}): Scenario {
  const rng = new Rng(seed, "scenario");
  const nodes = rng.pick([3, 3, 5]);
  const workUntil = rng.int(1500, 4000);
  const faults: Fault[] = [];
  const anyone = (): Target => (rng.chance(0.5) ? "leader" : rng.int(1, nodes));
  const count = rng.int(3, 14);
  for (let i = 0; i < count; i++) {
    const at = rng.int(200, workUntil);
    // Many bugs need a server to be back almost at once, before anybody has noticed that it was gone.
    const until = at + (rng.chance(0.35) ? rng.int(1, 40) : rng.int(50, 900));
    const roll = rng.next();
    if (roll < 0.35) {
      const node = anyone();
      faults.push({ at, kind: "crash", node });
      // "leader" would mean somebody else by then, so bring back whoever is down.
      for (let n = 1; n <= nodes; n++) if (node === n || node === "leader") faults.push({ at: until, kind: "restart", node: n });
    } else if (roll < 0.6) {
      const side: Target[] = [anyone()];
      if (nodes === 5 && rng.chance(0.6)) side.push(rng.int(1, nodes));
      faults.push({ at, kind: "split", side }, { at: until, kind: "heal" });
    } else if (roll < 0.78) {
      const node = anyone();
      faults.push({ at, kind: "pause", node });
      for (let n = 1; n <= nodes; n++) if (node === n || node === "leader") faults.push({ at: until, kind: "resume", node: n });
    } else if (roll < 0.92) {
      const a = rng.int(1, nodes);
      const b = (a + rng.int(0, nodes - 2)) % nodes + 1;
      faults.push({ at, kind: "cut", a, b, oneWay: rng.chance(0.5) }, { at: until, kind: "join", a, b });
    } else faults.push({ at, kind: "loss", rate: rng.pick([0.1, 0.3]) }, { at: until, kind: "loss", rate: 0 });
  }
  let oneByOne = false;
  if (rng.chance(0.5)) {
    const moments = rng.pick<Moment[]>([["vote"], ["ack"], ["elected", "commit"], ["vote", "ack", "elected", "commit"]]);
    // Leaders that die at both ends of their reign leave entries half-copied, if those travel one at a time.
    oneByOne = moments.length === 2;
    for (let i = oneByOne ? rng.int(5, 12) : rng.int(2, 8); i > 0; i--) {
      faults.push({ at: rng.int(0, workUntil), kind: "trap", on: rng.pick(moments), down: rng.chance(0.5) ? rng.int(1, 30) : rng.int(100, 1200) });
    }
  } else if (rng.chance(0.3)) {
    // An election with servers rebooting in the middle of it, which chance alone hardly ever produces.
    const at = rng.int(300, workUntil);
    faults.push({ at, kind: "crash", node: "leader" });
    for (let t = at + 140; t < at + 340; t += rng.int(10, 40)) {
      const node = rng.int(1, nodes);
      faults.push({ at: t, kind: "crash", node }, { at: t + rng.int(1, 5), kind: "restart", node });
    }
    for (let node = 1; node <= nodes; node++) faults.push({ at: at + rng.int(400, 900), kind: "restart", node });
  }
  // Many clients reading while the leader keeps falling asleep: the one way to be answered from the past.
  const sleepy = rng.chance(0.2);
  if (sleepy) {
    for (let at = rng.int(400, 700); at < workUntil; at += rng.int(700, 1100)) {
      faults.push({ at, kind: "pause", node: "leader" });
      for (let node = 1; node <= nodes; node++) faults.push({ at: at + rng.int(300, 600), kind: "resume", node });
    }
  }
  faults.sort((x, y) => x.at - y.at);
  return {
    seed, nodes, clients: sleepy ? 5 : rng.int(2, 5), workUntil, maxOps: 400,
    loss: rng.pick([0, 0, 0.02, 0.1]), duplicate: rng.pick([0, 0.05, 0.2]), compactAfter: rng.pick([5, 20, 1000]),
    // One entry per message exposes half-finished replication; slow links make elections collide.
    maxBatch: oneByOne ? 1 : rng.pick([1, 2, 128]), reads: sleepy ? 0.8 : rng.pick([0.2, 0.5, 0.9]), latency: rng.pick<[number, number]>([[1, 20], [1, 20], [5, 70]]), faults, rules,
  };
}

export function toWorld(s: Scenario, extra: Partial<WorldConfig> = {}): World { return new World({ ...s, ...extra }); }

/** Plays a scenario to the end, repairs the cluster, and checks everything there is to check. */
export function play(s: Scenario, extra: Partial<WorldConfig> = {}): Outcome {
  const world = toWorld(s, extra);
  world.runUntil(s.workUntil);
  if (!world.violation) world.repair();
  world.runUntil(s.workUntil + SETTLE_MS);
  // What clients saw comes first: it is the promise, and everything else is how it is kept.
  if (!world.violation) world.checkHistory();
  if (!world.violation) world.checkRecovered();
  return { violation: world.violation, world };
}

/**
 * Cuts a failing scenario down to something a person can follow: fewer faults (delta debugging, after
 * Zeller), fewer clients, fewer operations, a quieter network. Every candidate is really run, and
 * kept only if it still breaks in the same way.
 */
export function shrink(start: Scenario, kind: Violation["kind"], onTry?: (tries: number, best: Scenario) => void): Scenario {
  let best = start;
  let tries = 0;
  const attempt = (change: Partial<Scenario>): boolean => {
    const s = { ...best, ...change };
    tries++;
    const { violation } = play(s);
    const works = violation?.kind === kind;
    // Nothing after the failure matters.
    if (works) best = { ...s, faults: s.faults.filter((f) => f.at <= violation.at) };
    onTry?.(tries, best);
    return works;
  };

  for (let again = true; again;) {
    again = false;
    for (let size = Math.ceil(best.faults.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
      for (let i = 0; i < best.faults.length;) {
        const without = best.faults.filter((_, j) => j < i || j >= i + size);
        if (attempt({ faults: without })) again = true;
        else i += size;
      }
    }
    for (const quiet of [{ loss: 0 }, { duplicate: 0 }, { compactAfter: 1000 }, { maxBatch: 128 }] as Partial<Scenario>[]) {
      const [k, v] = Object.entries(quiet)[0]!;
      if (best[k as keyof Scenario] !== v && attempt(quiet)) again = true;
    }
    while (best.clients > 1 && attempt({ clients: best.clients - 1 })) again = true;
    for (let step = best.maxOps >> 1; step >= 1; step >>= 1) {
      while (best.maxOps > step && attempt({ maxOps: best.maxOps - step })) again = true;
    }
  }
  return best;
}
