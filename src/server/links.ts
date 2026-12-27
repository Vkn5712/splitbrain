import { connect, createServer, type Server, type Socket } from "node:net";
import { createInterface } from "node:readline";

import type { Command } from "../kv/machine.ts";
import type { Message, NodeId } from "../raft/types.ts";

export type Address = { host: string; port: number };

/** Beyond this much unsent data a peer is not keeping up. Raft resends, so dropping is safe and waiting is not. */
const MAX_BACKLOG = 8 * 1024 * 1024;

/** One-way TCP connections to every other server, one JSON message per line. A message that cannot be sent is dropped. */
export class Links {
  /** Peers to ignore in both directions, for testing partitions. */
  blocked = new Set<NodeId>();
  private readonly id: NodeId;
  private readonly sockets = new Map<NodeId, Socket>();
  private readonly incoming = new Set<Socket>();
  private readonly server: Server;
  private closed = false;

  constructor(id: NodeId, addresses: ReadonlyMap<NodeId, Address>, onMessage: (from: NodeId, msg: Message<Command>) => void) {
    this.id = id;
    this.server = createServer((socket) => {
      this.incoming.add(socket);
      socket.on("close", () => this.incoming.delete(socket)).on("error", () => socket.destroy());
      createInterface({ input: socket }).on("line", (line) => {
        let m: { from: NodeId; msg: Message<Command> };
        try { m = JSON.parse(line); } catch { socket.destroy(); return; }   // cut off in the middle of a line
        if (!this.blocked.has(m.from)) onMessage(m.from, m.msg);
      }).on("error", () => {});
    }).listen(addresses.get(id)!.port, addresses.get(id)!.host);
    for (const [peer, address] of addresses) if (peer !== id) this.dial(peer, address);
  }

  send(to: NodeId, msg: Message<Command>): void {
    const s = this.sockets.get(to);
    if (!s || s.connecting || s.writableLength > MAX_BACKLOG || this.blocked.has(to)) return;
    s.write(`${JSON.stringify({ from: this.id, msg })}\n`);
  }

  close(): void {
    this.closed = true;
    this.server.close();
    for (const s of [...this.sockets.values(), ...this.incoming]) s.destroy();
  }

  private dial(peer: NodeId, address: Address): void {
    const s = connect(address).setNoDelay(true);
    this.sockets.set(peer, s);
    s.on("error", () => {}).on("close", () => {
      if (!this.closed) setTimeout(() => this.closed || this.dial(peer, address), 100);
    });
  }
}
