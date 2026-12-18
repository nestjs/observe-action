import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setupsOf } from "./reader/setup.js";
import { isSource, Side } from "./changes.js";

const run = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;
/** A pull request past this is a rewrite, and no comment could hold it. */
const MAX_FILES = 1_000;
/** Generated code, whatever it is called. */
const MAX_FILE_LENGTH = 1024 * 1024;
const MAX_SETUP_FILES = 100;
const CONCURRENCY = 8;

/** Where Nest applications set their prefix and versions, as the editor extension looks. */
const SETUP_FILE = /(^|\/)(main|bootstrap|server|app\.setup|setup-app)\.ts$/;
const NOT_OURS = /(^|\/)(node_modules|dist|build|coverage)\//;

/** Said to whoever set the workflow up. */
export class SetupError extends Error {}

/**
 * The pull request as two versions of its files.
 *
 * GitHub runs `pull_request` workflows on a commit that merges the pull
 * request into its base, so the commit's first parent is the base and the
 * difference is exactly what merging would do. Read from git's objects: the
 * files on disk are not looked at, and nothing of the repository is run.
 */
export async function readPullRequest(
  directory: string,
  mergeSha: string,
): Promise<{ base: Side; head: Side }> {
  if (!/^[0-9a-f]{40,64}$/.test(mergeSha)) {
    throw new SetupError("GITHUB_SHA is not a commit.");
  }
  const git = async (...args: string[]) =>
    (
      await run(
        "git",
        // In a container job the checkout belongs to another user.
        ["-c", "safe.directory=*", "-c", "core.fsmonitor=false", ...args],
        { cwd: directory, maxBuffer: MAX_BUFFER, encoding: "utf8" },
      )
    ).stdout;
  const exists = async (commit: string) => {
    try {
      await git("rev-parse", "--verify", "--quiet", `${commit}^{commit}`);
      return true;
    } catch {
      return false;
    }
  };
  if (!(await exists(`${mergeSha}^2`))) {
    // `actions/checkout` fetches the one commit unless told otherwise.
    await git(
      "fetch",
      "--no-tags",
      "--quiet",
      "--depth=2",
      "origin",
      mergeSha,
    ).catch(() => undefined);
    if (!(await exists(`${mergeSha}^2`))) {
      throw new SetupError(
        "The pull request's base is not in this checkout. Run actions/checkout before this step, with `fetch-depth: 2`.",
      );
    }
  }
  const baseSha = `${mergeSha}^1`;
  const changed = (
    await git(
      "diff",
      "--name-status",
      "--no-renames",
      "--no-ext-diff",
      "-z",
      baseSha,
      mergeSha,
      "--",
      "*.ts",
    )
  ).split("\0");
  const before: string[] = [];
  const after: string[] = [];
  for (let index = 0; index + 1 < changed.length; index += 2) {
    const [status, path] = [changed[index]!, changed[index + 1]!];
    if (!isSource(path)) {
      continue;
    }
    if (status !== "A") {
      before.push(path);
    }
    if (status !== "D") {
      after.push(path);
    }
  }
  if (before.length + after.length > 2 * MAX_FILES) {
    throw new SetupError(
      `This pull request changes more than ${MAX_FILES} source files, which is more than one comment can say anything about.`,
    );
  }
  const read = async (commit: string, paths: string[]) => {
    const files: Side["files"] = [];
    for (let index = 0; index < paths.length; index += CONCURRENCY) {
      const texts = await Promise.all(
        paths.slice(index, index + CONCURRENCY).map(async (path) => ({
          path,
          text: await git("cat-file", "blob", `${commit}:${path}`),
        })),
      );
      files.push(...texts.filter(({ text }) => text.length <= MAX_FILE_LENGTH));
    }
    return files;
  };
  const side = async (commit: string, paths: string[]): Promise<Side> => {
    const setupFiles = paths.length
      ? (await git("ls-tree", "-r", "-z", "--name-only", commit))
          .split("\0")
          .filter((path) => SETUP_FILE.test(path) && !NOT_OURS.test(path))
          .slice(0, MAX_SETUP_FILES)
      : [];
    return {
      files: await read(commit, paths),
      setups: setupsOf(await read(commit, setupFiles)),
    };
  };
  return {
    base: await side(baseSha, before),
    head: await side(mergeSha, after),
  };
}
