import { open, readFile, rename, rm, mkdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { crc32 } from "node:zlib";

import { applyWrite } from "../raft/durable.ts";
import type { DiskWrite, Durable } from "../raft/types.ts";

/**
 * Each record: body length, checksum of that length, checksum of the body (4 bytes each), then the
 * body as JSON. The length has its own checksum because a damaged length would otherwise look exactly
 * like a write that was cut short, and everything after it would be thrown away without a word.
 */
const HEADER = 12;

export class CorruptLog extends Error {}

export function encode(body: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(body));
  const out = Buffer.allocUnsafe(HEADER + json.length);
  out.writeUInt32LE(json.length, 0);
  out.writeUInt32LE(crc32(out.subarray(0, 4)), 4);
  out.writeUInt32LE(crc32(json), 8);
  json.copy(out, HEADER);
  return out;
}

/**
 * Reads records back. The last one may be incomplete, if power went while it was being written; nobody
 * was ever told that it was safe, so it is dropped. Damage anywhere else means the disk has lost
 * something that this server promised to keep, and it must not start.
 */
export function decode(file: Buffer): { records: unknown[]; length: number } {
  const records: unknown[] = [];
  let at = 0;
  while (at < file.length) {
    const rest = file.length - at;
    // Some file systems extend a file before the data arrives, which leaves zeros at the end.
    if (rest < HEADER || file.subarray(at).every((b) => b === 0)) break;
    const size = file.readUInt32LE(at);
    if (crc32(file.subarray(at, at + 4)) !== file.readUInt32LE(at + 4)) throw new CorruptLog(`damaged record header at byte ${at}`);
    if (rest < HEADER + size) break;
    const body = file.subarray(at + HEADER, at + HEADER + size);
    if (crc32(body) !== file.readUInt32LE(at + 8)) {
      if (rest === HEADER + size) break;
      throw new CorruptLog(`damaged record at byte ${at}, with more records after it`);
    }
    records.push(JSON.parse(body.toString()));
    at += HEADER + size;
  }
  return { records, length: at };
}

/** Keeps one server's Raft state in one append-only file. */
export class Storage<C> {
  state: Durable<C> = { term: 0, vote: null, snapshot: null, entries: [] };
  private readonly dir: string;
  private file!: FileHandle;

  private constructor(dir: string) { this.dir = dir; }

  static async open<C>(dir: string): Promise<Storage<C>> {
    const s = new Storage<C>(dir);
    await mkdir(dir, { recursive: true });
    const old = await readFile(s.path).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (old) {
      const { records, length } = decode(old);
      const [first, ...writes] = records as [Durable<C>, ...DiskWrite<C>[]];
      if (first) s.state = writes.reduce(applyWrite<C>, first);
      s.file = await open(s.path, "r+");
      await s.file.truncate(length);
      await s.file.sync();
      await s.file.close();
      s.file = await open(s.path, "a");
      if (first) return s;
      await s.file.close();
    }
    await s.rewrite();
    return s;
  }

  /** Resolves once the write would survive losing power. */
  async write(w: DiskWrite<C>): Promise<void> {
    this.state = applyWrite(this.state, w);
    if (w.snapshot) {
      await this.file.close();
      return this.rewrite();
    }
    await this.file.appendFile(encode(w));
    await this.file.datasync();
  }

  close(): Promise<void> { return this.file.close(); }

  private get path(): string { return join(this.dir, "log"); }

  /** Starts the file again with just the current state. The old file stays until the new one is complete. */
  private async rewrite(): Promise<void> {
    const temporary = `${this.path}.new`;
    await rm(temporary, { force: true });
    const f = await open(temporary, "a");
    await f.appendFile(encode(this.state));
    await f.sync();
    await f.close();
    await rename(temporary, this.path);
    // The rename has to survive too. Windows does not let you sync a directory, and does not need it.
    if (process.platform !== "win32") {
      const d = await open(this.dir, "r");
      await d.sync();
      await d.close();
    }
    this.file = await open(this.path, "a");
  }
}
