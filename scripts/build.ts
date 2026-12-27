/** Builds the page and the one-file component into dist/. */
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { build, type Plugin } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const web = join(root, "src/web");
const dist = join(root, "dist");

/** `import text from "inline:file"` gives the finished file as a string, so that everything ends up in one script. */
const inline: Plugin = {
  name: "inline",
  setup(b) {
    b.onResolve({ filter: /^inline:/ }, ({ path }) => ({ path: join(web, path.slice(7)), namespace: "inline" }));
    b.onLoad({ filter: /.*/, namespace: "inline" }, async ({ path }) => {
      const out = await build({ entryPoints: [path], bundle: true, minify: true, write: false, target: "es2023", format: path.endsWith(".ts") ? "iife" : undefined });
      return { contents: out.outputFiles[0]!.text, loader: "text", watchDirs: [web] };
    });
  },
};

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await build({ entryPoints: [join(web, "element.ts")], outfile: join(dist, "splitbrain.js"), bundle: true, minify: true, format: "esm", target: "es2023", plugins: [inline], legalComments: "none" });
await copyFile(join(web, "index.html"), join(dist, "index.html"));
await copyFile(join(web, "page.css"), join(dist, "page.css"));
await copyFile(join(root, "node_modules/@fontsource-variable/instrument-sans/files/instrument-sans-latin-wght-normal.woff2"), join(dist, "instrument-sans.woff2"));
await copyFile(join(root, "node_modules/@fontsource-variable/instrument-sans/LICENSE"), join(dist, "instrument-sans-LICENSE.txt"));
await copyFile(join(root, "docs/preview.png"), join(dist, "preview.png")).catch(() => {});
console.log(`dist/splitbrain.js is ${Math.round((await stat(join(dist, "splitbrain.js"))).size / 1024)} kB`);
