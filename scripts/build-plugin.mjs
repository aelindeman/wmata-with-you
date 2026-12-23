import { build } from "esbuild";

await build({
  entryPoints: ["src/plugin/index.ts"],
  outfile: "src/plugin/index.js",
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2020"],
  minify: true,
  define: {
    __WMATA_API_KEY__: JSON.stringify(process?.env?.WMATA_API_KEY ?? ""),
  },
});
