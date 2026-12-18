// `src/reader` is a copy of the reader of the editor extension
// (https://github.com/nestjs/observe-vscode, `src`). This says whether the two
// still match: node scripts/check-reader.mjs ../observe-vscode
import { readFileSync } from "node:fs";
import { join } from "node:path";

const FILES = ["source.ts", "routes.ts", "setup.ts"];
const other = process.argv[2];
if (!other) {
  console.error(
    "Usage: node scripts/check-reader.mjs <path to observe-vscode>",
  );
  process.exit(2);
}

const differing = FILES.filter(
  (file) =>
    readFileSync(join("src/reader", file), "utf8") !==
    readFileSync(join(other, "src", file), "utf8"),
);
if (differing.length) {
  console.error(`Differs from ${other}/src: ${differing.join(", ")}`);
  process.exit(1);
}
console.log("src/reader matches.");
