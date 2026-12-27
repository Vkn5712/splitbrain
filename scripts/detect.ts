/** How many random histories does it take to notice each missing rule?  node scripts/detect.ts [rules, separated by commas] [searches per rule] */
import { ALL_RULES, type RuleName } from "../src/raft/types.ts";
import { play, scenarioFor } from "../src/sim/fuzz.ts";

const [names = Object.keys(ALL_RULES).join(), times = "9"] = process.argv.slice(2);
for (const rule of names.split(",") as RuleName[]) {
  const counts = Array.from({ length: Number(times) }, (_, i) => {
    for (let n = 1; ; n++) if (play(scenarioFor(i * 1_000_000 + n, { [rule]: false })).violation) return n;
  }).sort((a, b) => a - b);
  console.log(`| ${rule} | ${counts[counts.length >> 1]} | ${counts.at(-1)} |`);
}
