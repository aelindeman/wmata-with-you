import { build } from "esbuild";

const args = process.argv.slice(2);
const allowTestKey = args.includes("--test");
const minify = args.includes("--minify");

const apiKey = process.env.WMATA_API_KEY || (allowTestKey ? "test-api-key" : "");
if (!apiKey) {
  console.error(
    "WMATA_API_KEY is required to build the plugin. Run with WMATA_API_KEY=... or fnox exec -- ...",
  );
  process.exit(1);
}

await build({
  entryPoints: ["src/plugin/main.ts"],
  outfile: "src/plugin/index.js",
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2020"],
  minify,
  define: {
    __WMATA_API_KEY__: JSON.stringify(apiKey),
  },
});
