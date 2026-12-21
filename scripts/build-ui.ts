/**
 * Builds the dashboard SPA into public/ for Workers static assets
 * (wrangler [assets]) and the Bun dev server. Zero dependencies:
 * Bun.build bundles ui/src/main.ts; html/css are copied verbatim.
 * Generated files are gitignored; run `bun run build:ui` before deploy.
 * Split deploy: SINTRY_API_BASE_URL=https://api.<domain> bun run build:ui
 */
import { copyFile, mkdir, readdir } from "node:fs/promises";

await mkdir("public", { recursive: true });
const result = await Bun.build({
  entrypoints: ["ui/src/main.ts"],
  outdir: "public",
  naming: "app.js",
  minify: true,
  target: "browser",
  define: {
    __SINTRY_API_BASE__: JSON.stringify(process.env.SINTRY_API_BASE_URL ?? ""),
  },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
await copyFile("ui/index.html", "public/index.html");
await copyFile("ui/styles.css", "public/styles.css");
await mkdir("public/fonts", { recursive: true });
for (const file of await readdir("ui/fonts")) {
  await copyFile(`ui/fonts/${file}`, `public/fonts/${file}`);
}
await mkdir("public/assets", { recursive: true });
for (const file of await readdir("ui/assets")) {
  await copyFile(`ui/assets/${file}`, `public/assets/${file}`);
}
const bytes = result.outputs.reduce((sum, output) => sum + output.size, 0);
console.log(`ui built: public/app.js ${(bytes / 1024).toFixed(1)} KiB + index.html + styles.css`);
