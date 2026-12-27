import { checkLinearizable } from "../check/linearizable.ts";
import type { Violation } from "../check/invariants.ts";
import type { RuleName } from "../raft/types.ts";
import { play, scenarioFor, shrink, type Scenario } from "../sim/fuzz.ts";

export type Finding = {
  scenario: Scenario; violation: Violation;
  /** When it can first be seen to have gone wrong. */
  end: number;
  before: { faults: number; clients: number; operations: number };
  after: { faults: number; clients: number; operations: number };
};

export type HuntEvent =
  | { type: "searching"; histories: number }
  | { type: "shrinking"; histories: number; tries: number; from: number; to: number }
  | { type: "found"; histories: number; tries: number; ms: number; finding: Finding }
  | { type: "nothing"; histories: number };

const SEARCH_MS = 45_000;
/** After the first failure, keep looking this long for one that makes a shorter story. */
const POLISH_MS = 2500;

/** The clearer the failure is to an outsider, the lower. */
const CLARITY: Record<Violation["kind"], number> = {
  "not-linearizable": 0, "two-leaders": 6, "lost-commit": 6, "diverged": 8, "unsafe-request": 10, "log-mismatch": 20,
  "different-data": 60, "stuck": 80,
};

const size = (s: Scenario, operations: number) => ({ faults: s.faults.length, clients: s.clients, operations });

/** Searches random histories with one rule switched off, and shrinks what it finds. */
export function hunt(rule: RuleName, seed: number, tell: (e: HuntEvent) => void): void {
  const start = performance.now();
  let histories = 0, tries = 0, last = 0, firstAt = Infinity;
  let best: { finding: Finding; cost: number } | null = null;
  const say = (e: HuntEvent) => {
    if (performance.now() - last < 60) return;
    last = performance.now();
    tell(e);
  };

  while (performance.now() < Math.min(start + SEARCH_MS, firstAt + POLISH_MS)) {
    const found = scenarioFor(seed++, { [rule]: false });
    const first = play(found);
    histories++;
    if (!best) say({ type: "searching", histories });
    if (!first.violation) continue;
    if (best && CLARITY[first.violation.kind] >= best.cost) continue;
    firstAt = Math.min(firstAt, performance.now());
    const small = shrink(found, first.violation.kind, (n, s) => {
      tries++;
      if (!best) say({ type: "shrinking", histories, tries: n, from: found.faults.length, to: s.faults.length });
    });
    const again = play(small);
    const violation = again.violation!;
    const verdict = checkLinearizable(again.world.history);
    const end = violation.kind === "not-linearizable" && !verdict.ok ? verdict.culprit.end + 1 : violation.at;
    const operations = again.world.history.filter((o) => o.start <= end).length;
    const cost = CLARITY[violation.kind] + small.faults.length * 3 + small.clients * 2 + operations + end / 200;
    if (best && best.cost <= cost) continue;
    best = {
      cost, finding: {
        scenario: small, violation, end, before: size(found, first.world.history.length), after: size(small, operations),
      },
    };
  }
  tell(best ? { type: "found", histories, tries, ms: performance.now() - start, finding: best.finding } : { type: "nothing", histories });
}
