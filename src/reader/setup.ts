import { parseRoutingSetup, RoutingSetup } from "./source.js";

export const NO_SETUP: RoutingSetup = { globalPrefix: null, versioning: null };

/** How the application whose main.ts is in this directory sets up its routes. */
export interface DirectorySetup {
  directory: string;
  setup: RoutingSetup;
}

export const directoryOf = (path: string) =>
  path.includes("/") ? path.replace(/\/[^/]*$/, "") : "";

/** What the setup files say, one answer for each directory that has any. */
export function setupsOf(
  files: Array<{ path: string; text: string }>,
): DirectorySetup[] {
  const byDirectory = new Map<string, RoutingSetup>();
  for (const { path, text } of [...files].sort((a, b) =>
    a.path.localeCompare(b.path),
  )) {
    const setup = parseRoutingSetup(text);
    const known = byDirectory.get(directoryOf(path)) ?? NO_SETUP;
    byDirectory.set(directoryOf(path), {
      globalPrefix: known.globalPrefix ?? setup.globalPrefix,
      versioning: known.versioning ?? setup.versioning,
    });
  }
  return [...byDirectory].map(([directory, setup]) => ({ directory, setup }));
}

/** The setup that shares the most directories with the file. */
export function nearestSetup(
  setups: DirectorySetup[],
  path: string,
): RoutingSetup {
  const directory = directoryOf(path).split("/");
  let best = NO_SETUP;
  let bestDepth = -1;
  for (const candidate of setups) {
    const segments = candidate.directory.split("/");
    let shared = 0;
    while (shared < segments.length && segments[shared] === directory[shared]) {
      shared += 1;
    }
    if (shared > bestDepth) {
      bestDepth = shared;
      best = candidate.setup;
    }
  }
  return best;
}
