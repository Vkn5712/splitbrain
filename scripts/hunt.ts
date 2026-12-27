/** Searches random histories for a violation:  node scripts/hunt.ts [rule to switch off | none] [seconds] [first seed] */
import { play, scenarioFor, shrink } from "../src/sim/fuzz.ts";

const [rule = "none", seconds = "20", first = "1"] = process.argv.slice(2);
const rules = rule === "none" ? {} : { [rule]: false };
const start = performance.now();
let seed = Number(first);
let messages = 0, ops = 0, elections = 0, crashes = 0;
for (; performance.now() - start < Number(seconds) * 1000; seed++) {
  const s = scenarioFor(seed, rules);
  const { violation, world } = play(s);
  messages += world.stats.messages; ops += world.history.length; elections += world.stats.elections; crashes += world.stats.crashes;
  if (!violation) continue;
  console.log(`${rule}: seed ${seed} after ${seed - Number(first) + 1} histories, ${((performance.now() - start) / 1000).toFixed(1)} s\n  ${violation.kind}: ${violation.text}`);
  const small = shrink(s, violation.kind);
  const again = play(small);
  console.log(`  shrunk ${s.faults.length} faults, ${s.clients} clients -> ${small.faults.length} faults, ${small.clients} clients, ${again.world.history.length} operations`);
  console.log(`  ${JSON.stringify(small.faults)}\n  ${again.violation!.text}`);
  process.exit(rule === "none" ? 1 : 0);
}
console.log(`${rule}: nothing found in ${seed - Number(first)} histories (${ops} operations, ${messages} messages, ${elections} elections, ${crashes} crashes)`);
