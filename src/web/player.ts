import type { Violation } from "../check/invariants.ts";
import { World, type Fault, type WorldConfig, type WorldEvent } from "../sim/world.ts";

type Action = Fault extends infer F ? (F extends Fault ? Omit<F, "at"> : never) : never;

/**
 * Plays a world forwards and backwards. A world cannot run in reverse, but it always replays the same
 * way, so going back means starting again and stopping earlier. That takes a few milliseconds.
 */
export class Player {
  world!: World;
  playing = false;
  /** Simulated milliseconds per real second. */
  rate: number;
  /** What the visitor did, and when. Together with the seed this is the whole session. */
  actions: Fault[];
  readonly config: WorldConfig;
  /** Where a replay ends. Infinity for a session that is still being made up. */
  readonly end: number;
  readonly repairAt: number;

  constructor(config: WorldConfig, { rate = 100, end = Infinity, repairAt = Infinity, actions = [] as Fault[] } = {}) {
    this.config = config;
    this.rate = rate;
    this.end = end;
    this.repairAt = repairAt;
    this.actions = actions;
    this.rebuild();
  }

  get now(): number { return this.world.now; }
  get violation(): Violation | null { return this.world.violation; }
  get atEnd(): boolean { return this.now >= this.end || this.violation !== null; }

  private rebuild(): void {
    this.world = new World({ ...this.config, faults: [...(this.config.faults ?? []), ...this.actions], record: true });
  }

  private run(to: number): void {
    const w = this.world;
    if (w.now < this.repairAt && to >= this.repairAt) {
      w.runUntil(this.repairAt);
      if (!w.violation) w.repair();
    }
    w.runUntil(to);
  }

  /** Moves on by some real time. Never does more than a frame can bear. */
  advance(realMs: number): void {
    if (!this.playing) return;
    this.run(Math.min(this.end, this.now + (Math.min(realMs, 100) * this.rate) / 1000));
    if (this.atEnd) this.playing = false;
  }

  seek(time: number): void {
    const to = Math.max(0, Math.min(time, this.end));
    if (to < this.now) this.rebuild();
    this.run(to);
  }

  /** Does something to the cluster now. After going back, this starts a different future. */
  act(action: Action): void {
    const { now } = this;
    if (this.actions.some((a) => a.at > now)) {
      this.actions = this.actions.filter((a) => a.at <= now);
      this.rebuild();
      this.run(now);
    }
    const fault = { ...action, at: now } as Fault;
    this.actions = [...this.actions, fault];
    this.world.apply(fault);
  }

  /** Every event up to a given time, whether or not it has been played yet. */
  eventsUntil(time: number): WorldEvent[] {
    if (time <= this.now) return this.world.events;
    const p = new Player(this.config, { end: this.end, repairAt: this.repairAt, actions: this.actions });
    p.seek(time);
    return p.world.events;
  }
}
