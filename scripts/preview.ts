/** Serves dist/ on this machine:  node scripts/preview.ts [port] */
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";

const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".png": "image/png", ".txt": "text/plain" };
const port = Number(process.argv[2] ?? 4173);
createServer(async (req, res) => {
  const path = normalize(new URL(req.url!, "http://x").pathname).replace(/^[\\/]+/, "") || "index.html";
  try {
    const file = await readFile(join("dist", path));
    res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream" }).end(file);
  } catch {
    res.writeHead(404).end();
  }
}).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}`));
