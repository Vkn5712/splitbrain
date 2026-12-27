import workerSource from "inline:worker.ts";

import type { RuleName } from "../raft/types.ts";
import type { HuntEvent } from "./hunt.ts";

/**
 * Hunts on several threads at once, each with its own seeds, and reports the first find. The worker's
 * code travels inside this file, so a page that embeds the component has nothing else to serve.
 */
export function search(rule: RuleName, tell: (e: HuntEvent) => void): () => void {
  const url = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
  const count = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
  const histories = new Array<number>(count).fill(0);
  const total = () => histories.reduce((a, b) => a + b, 0);
  let left = count;
  let shrinking: number | null = null;
  const workers = histories.map((_, i) => {
    const w = new Worker(url);
    w.onmessage = ({ data }: MessageEvent<HuntEvent>) => {
      histories[i] = data.histories;
      if (data.type === "found") { stop(); return tell({ ...data, histories: total() }); }
      if (data.type === "nothing") { if (--left === 0) { stop(); tell({ type: "nothing", histories: total() }); } return; }
      if (data.type === "shrinking") shrinking ??= i;
      if (shrinking === null || (shrinking === i && data.type === "shrinking")) tell({ ...data, histories: total() });
    };
    w.postMessage({ rule, seed: Math.floor(Math.random() * 2 ** 31) });
    return w;
  });
  const stop = () => { for (const w of workers) w.terminate(); URL.revokeObjectURL(url); };
  return stop;
}
