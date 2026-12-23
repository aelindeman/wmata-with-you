import { build } from "esbuild";

const apiKey = JSON.stringify(process.env.WMATA_API_KEY).trim();
if (!apiKey) {
  console.warn("WMATA_API_KEY is missing! Run with WMATA_API_KEY=... or fnox exec -- ...");
}

await build({
  entryPoints: ["src/plugin/main.ts"],
  outfile: "src/plugin/index.js",
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2020"],
  minify: true,
  define: {
    __WMATA_API_KEY__: apiKey,
  },
});
