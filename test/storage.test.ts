import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { DiskWrite } from "../src/raft/types.ts";
import { CorruptLog, decode, encode, Storage } from "../src/server/storage.ts";

const dirs: string[] = [];
const newDir = async () => { const d = await mkdtemp(join(tmpdir(), "splitbrain-")); dirs.push(d); return d; };
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

const entry = (index: number, term = 1, data = `w${index}`) => ({ index, term, data });
const writes: DiskWrite<string>[] = [
  { hard: { term: 1, vote: 2 }, snapshot: null, log: null },
  { hard: null, snapshot: null, log: { from: 1, entries: [entry(1), entry(2), entry(3)] } },
  { hard: { term: 2, vote: null }, snapshot: null, log: { from: 3, entries: [entry(3, 2, "replaced")] } },
  { hard: null, snapshot: null, log: { from: 4, entries: [entry(4, 2)] } },
];

test("everything written is there after opening again", async () => {
  const dir = await newDir();
  const a = await Storage.open<string>(dir);
  for (const w of writes) await a.write(w);
  await a.close();
  const b = await Storage.open<string>(dir);
  assert.deepEqual(b.state, { term: 2, vote: null, snapshot: null, entries: [entry(1), entry(2), entry(3, 2, "replaced"), entry(4, 2)] });
  await b.close();
});

test("a snapshot shortens the file and keeps what comes after it", async () => {
  const dir = await newDir();
  const a = await Storage.open<string>(dir);
  for (let i = 1; i <= 200; i++) await a.write({ hard: null, snapshot: null, log: { from: i, entries: [entry(i)] } });
  const before = (await stat(join(dir, "log"))).size;
  await a.write({ hard: null, snapshot: { index: 198, term: 1, state: "s" }, log: null });
  await a.write({ hard: null, snapshot: null, log: { from: 201, entries: [entry(201)] } });
  await a.close();
  assert.ok((await stat(join(dir, "log"))).size < before / 10);
  const b = await Storage.open<string>(dir);
  assert.deepEqual([b.state.snapshot?.index, b.state.entries.map((e) => e.index)], [198, [199, 200, 201]]);
  await b.close();
});

const records = writes.map(encode);
const file = Buffer.concat(records);

test("a file cut off at any byte gives back every complete record before the cut", () => {
  for (let cut = 0; cut <= file.length; cut++) {
    let complete = 0;
    for (let end = 0; complete < records.length && (end += records[complete]!.length) <= cut;) complete++;
    assert.deepEqual(decode(file.subarray(0, cut)).records, writes.slice(0, complete), `cut at ${cut}`);
  }
});

test("damage to any byte before the last record is refused, never skipped", () => {
  const last = file.length - records.at(-1)!.length;
  for (let at = 0; at < last; at++) {
    const bad = Buffer.from(file);
    bad[at]! ^= 0x40;
    assert.throws(() => decode(bad), CorruptLog, `byte ${at}`);
  }
});

test("zeros left at the end by a crash are ignored, and the server can go on writing", async () => {
  const dir = await newDir();
  const a = await Storage.open<string>(dir);
  for (const w of writes) await a.write(w);
  await a.close();
  const path = join(dir, "log");
  await writeFile(path, Buffer.concat([await readFile(path), Buffer.alloc(300)]));
  const b = await Storage.open<string>(dir);
  await b.write({ hard: null, snapshot: null, log: { from: 5, entries: [entry(5, 2)] } });
  await b.close();
  const c = await Storage.open<string>(dir);
  assert.equal(c.state.entries.at(-1)!.index, 5);
  await c.close();
});
