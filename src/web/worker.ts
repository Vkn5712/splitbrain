import type { RuleName } from "../raft/types.ts";
import { hunt, type HuntEvent } from "./hunt.ts";

const scope = self as unknown as { onmessage: (e: MessageEvent<{ rule: RuleName; seed: number }>) => void; postMessage(e: HuntEvent): void };
scope.onmessage = ({ data }) => hunt(data.rule, data.seed, (e) => scope.postMessage(e));
