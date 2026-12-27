import { ALL_RULES, type RuleName } from "../raft/types.ts";
import type { Scenario } from "../sim/fuzz.ts";
import type { Fault } from "../sim/world.ts";

/** What a link can carry: a session made by hand, or a failure that the hunt found. */
export type Shared =
  | { kind: "session"; seed: number; at: number; actions: Fault[] }
  | { kind: "finding"; rule: RuleName; scenario: Scenario; end: number; text: string; from: number };

const encode = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const decode = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));

export const toHash = (s: Shared): string => `#run=${encode(JSON.stringify(s))}`;

/** Reads a link. Anybody can write one, so everything in it is checked before it is run. */
export function fromHash(hash: string): Shared | null {
  const m = /^#run=([\w-]{1,20000})$/.exec(hash);
  if (!m) return null;
  try {
    const s = JSON.parse(decode(m[1]!)) as Shared;
    if (s.kind === "session") {
      if (!num(s.seed, 0, 2 ** 32) || !num(s.at, 0, 1_200_000) || !faults(s.actions, 5)) return null;
      return { kind: "session", seed: s.seed, at: s.at, actions: s.actions };
    }
    const c = s.scenario;
    const fine = s.kind === "finding" && Object.hasOwn(ALL_RULES, s.rule) && num(s.end, 0, 20_000) && num(s.from, 0, 1000) &&
      typeof s.text === "string" && s.text.length < 300 && num(c.seed, 0, 2 ** 32) && (c.nodes === 3 || c.nodes === 5) && num(c.clients, 1, 5) &&
      num(c.workUntil, 0, 5000) && num(c.maxOps, 0, 400) && num(c.loss, 0, 1) && num(c.duplicate, 0, 1) && num(c.compactAfter, 1, 1e6) &&
      num(c.maxBatch, 1, 1000) && num(c.reads, 0, 1) && Array.isArray(c.latency) && num(c.latency[0], 0, 1000) && num(c.latency[1], c.latency[0], 1000) &&
      faults(c.faults, c.nodes);
    return fine ? { ...s, scenario: { ...c, rules: { [s.rule]: false } } } : null;
  } catch {
    return null;
  }
}

const num = (v: unknown, min: number, max: number): v is number => typeof v === "number" && v >= min && v <= max;

function faults(list: unknown, nodes: number): list is Fault[] {
  const server = (v: unknown) => v === "leader" || (num(v, 1, nodes) && Number.isInteger(v));
  const value = (v: unknown) => v === null || typeof v === "number" || (typeof v === "string" && v.length <= 40);
  return Array.isArray(list) && list.length <= 300 && list.every((f: Fault) => {
    if (typeof f !== "object" || !f || !num(f.at, 0, 1_200_000)) return false;
    switch (f.kind) {
      case "crash": case "restart": case "pause": case "resume": return server(f.node);
      case "cut": case "join": return num(f.a, 1, nodes) && num(f.b, 1, nodes) && Number.isInteger(f.a) && Number.isInteger(f.b);
      case "split": return Array.isArray(f.side) && f.side.length <= nodes && f.side.every(server);
      case "heal": return true;
      case "loss": return num(f.rate, 0, 1);
      case "trap": return ["vote", "ack", "elected", "commit"].includes(f.on) && num(f.down, 0, 10_000);
      case "write": {
        const { op } = f;
        if (f.client !== "you" || typeof op !== "object" || !op || typeof op.key !== "string" || op.key.length > 20) return false;
        switch (op.kind) {
          case "get": case "del": return true;
          case "put": return op.value !== null && value(op.value);
          case "add": return typeof op.by === "number";
          case "cas": return value(op.from) && op.to !== null && value(op.to);
          default: return false;
        }
      }
      default: return false;
    }
  });
}
