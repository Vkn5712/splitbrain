import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { Client } from "./client.ts";
import type { Value } from "./kv/machine.ts";
import type { Member } from "./server/server.ts";
import { serve } from "./server/server.ts";

const USAGE = `splitbrain: a replicated key-value database

  node src/cli.ts cluster [--size 3] [--data data]     start a cluster on this machine
  node src/cli.ts serve --id 1 --cluster <list>        start one server of a cluster
  node src/cli.ts status                               show who leads and how far each server is
  node src/cli.ts get <key>
  node src/cli.ts set <key> <value>
  node src/cli.ts add <key> [amount]
  node src/cli.ts cas <key> <old value> <new value>
  node src/cli.ts del <key>

  --cluster lists host:raftPort:httpPort for every server, separated by commas, in order of id.
  Everything that talks to a cluster uses it too. Default: three servers on this machine.`;

const localCluster = (size: number) => Array.from({ length: size }, (_, i) => `127.0.0.1:${7001 + i}:${8101 + i}`).join(",");

function members(list: string): Member[] {
  return list.split(",").map((entry, i) => {
    const [host, raft, http] = entry.split(":");
    if (!host || !Number(raft) || !Number(http)) throw new Error(`"${entry}" is not host:raftPort:httpPort`);
    return { id: i + 1, raft: { host, port: Number(raft) }, http: { host, port: Number(http) } };
  });
}

const { values: flags, positionals: [command, key, ...rest] } = parseArgs({
  allowPositionals: true, allowNegative: false,
  options: {
    cluster: { type: "string" }, id: { type: "string" }, size: { type: "string", default: "3" },
    data: { type: "string", default: "data" }, "allow-faults": { type: "boolean" }, help: { type: "boolean", short: "h" },
  },
});
const cluster = members(flags.cluster ?? localCluster(command === "cluster" ? Number(flags.size) : 3));
const urls = cluster.map((m) => `http://${m.http.host}:${m.http.port}`);
const value = (s: string): Value => (s.trim() !== "" && Number.isFinite(Number(s)) ? Number(s) : s);

if (flags.help || !command) console.log(USAGE);
else if (command === "serve") {
  const id = Number(flags.id);
  if (!cluster.some((m) => m.id === id)) throw new Error("--id has to be a server in --cluster");
  const server = await serve({ id, members: cluster, dir: `${flags.data}/${id}`, allowFaults: flags["allow-faults"] });
  console.log(`server ${id} ready on ${urls[id - 1]}`);
  process.once("SIGINT", () => void server.close()).once("SIGTERM", () => void server.close());
} else if (command === "cluster") {
  const children: ChildProcess[] = cluster.map(({ id }) => spawn(process.execPath, [
    fileURLToPath(import.meta.url), "serve", "--id", String(id), "--cluster", flags.cluster ?? localCluster(cluster.length), "--data", flags.data,
  ], { stdio: "inherit" }));
  console.log("Press Ctrl+C to stop. Kill one of these processes to see the others carry on:",
    children.map((c, i) => `server ${i + 1} is ${c.pid}`).join(", "));
  process.once("SIGINT", () => {});
} else if (command === "status") {
  for (const [i, url] of urls.entries()) {
    const s = await fetch(`${url}/status`, { signal: AbortSignal.timeout(1000) }).then((r) => r.json(), () => null) as Record<string, unknown> | null;
    console.log(s ? `server ${i + 1}  ${String(s.role).padEnd(12)} term ${s.term}  applied ${s.applied}  data ${s.digest}` : `server ${i + 1}  down`);
  }
} else {
  const client = new Client(urls);
  if (!key) throw new Error(USAGE);
  switch (command) {
    case "get": console.log(await client.get(key)); break;
    case "set": console.log(await client.set(key, value(rest[0]!))); break;
    case "add": console.log(await client.add(key, Number(rest[0] ?? 1))); break;
    case "cas": console.log(await client.compareAndSet(key, value(rest[0]!), value(rest[1]!))); break;
    case "del": console.log(await client.delete(key)); break;
    default: throw new Error(USAGE);
  }
}
