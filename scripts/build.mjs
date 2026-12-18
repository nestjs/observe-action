import { build } from "esbuild";

// Committed, because GitHub runs it as it is in the repository.
await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/index.js",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node24",
  minify: true,
  legalComments: "eof",
  logLevel: "info",
});
