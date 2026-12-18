import ts from "typescript";
import { RouteGroup, routeGroups } from "./reader/routes.js";
import { DirectorySetup, nearestSetup } from "./reader/setup.js";
import { parseSource, SourceClass } from "./reader/source.js";

/** What the API takes for one pull request. */
export const MAX_METHODS = 200;
const MAX_GROUPS = 8;
const MAX_ROUTES_PER_GROUP = 20;
const MAX_NAME_LENGTH = 255;
/** The API reads no body over 100 kB. */
const MAX_BYTES = 90_000;

/** One side of the pull request: the changed files as they are there. */
export interface Side {
  files: Array<{ path: string; text: string }>;
  setups: DirectorySetup[];
}

export type Change = "changed" | "new" | "removed";

/** The whole of what leaves the runner about one method. */
export interface MethodChange {
  className: string;
  methodKey: string;
  change: Change;
  /** Ways the application may mount a handler, likeliest first. */
  groups?: Array<{ routes: Array<{ method: string; path: string }> }>;
}

interface Declared {
  className: string;
  methodKey: string;
  /** What each declaration of this name says; a name can be in several files. */
  bodies: string[];
  groups: RouteGroup[];
}

/** Application code: what a test declares never runs in production. */
export function isSource(path: string): boolean {
  // Under `src` these are an application's own names: a build, an insurance's coverage.
  const [outside = ""] = path.split(/(?<=^|\/)src\//);
  return (
    path.endsWith(".ts") &&
    !/\.(d|spec|test|e2e-spec|int-spec|stories)\.ts$/.test(path) &&
    !/(^|\/)(node_modules|test|tests|e2e|__tests__|__mocks__)\//.test(path) &&
    !/(^|\/)(dist|build|coverage)\//.test(outside)
  );
}

/**
 * The methods whose own code differs between two versions of some files.
 *
 * Matched by class and method name over all of the files, as production knows
 * them, so a class moved to another file has not changed.
 */
export function changesBetween(
  base: Side,
  head: Side,
  routePrefix: string,
): { methods: MethodChange[]; leftOut: number } {
  const before = declaredIn(base, routePrefix);
  const after = declaredIn(head, routePrefix);
  const changes: MethodChange[] = [];
  const add = (
    { className, methodKey }: Declared,
    change: Change,
    groups: RouteGroup[],
  ) => {
    const sent = groups
      .filter(
        ({ routes }) =>
          routes.length > 0 &&
          routes.every(({ path }) => path.length <= MAX_NAME_LENGTH),
      )
      .slice(0, MAX_GROUPS)
      .map(({ routes }) => ({
        routes: routes
          .slice(0, MAX_ROUTES_PER_GROUP)
          .map(({ httpMethod, path }) => ({ method: httpMethod, path })),
      }));
    changes.push({
      className,
      methodKey,
      change,
      ...(sent.length > 0 ? { groups: sent } : {}),
    });
  };
  for (const [key, declared] of before) {
    const now = after.get(key);
    if (!now) {
      add(declared, "removed", declared.groups);
    } else if (now.bodies.join("\0") !== declared.bodies.join("\0")) {
      // Where production has it first, then where it is going.
      add(declared, "changed", distinct([...declared.groups, ...now.groups]));
    }
  }
  for (const [key, declared] of after) {
    if (!before.has(key)) {
      add(declared, "new", declared.groups);
    }
  }
  // What runs in production first, should not all of them fit.
  const order: Change[] = ["changed", "removed", "new"];
  changes.sort((a, b) => order.indexOf(a.change) - order.indexOf(b.change));
  const methods: MethodChange[] = [];
  let bytes = 0;
  for (const change of changes.slice(0, MAX_METHODS)) {
    bytes += Buffer.byteLength(JSON.stringify(change)) + 1;
    if (bytes > MAX_BYTES) {
      break;
    }
    methods.push(change);
  }
  return { methods, leftOut: changes.length - methods.length };
}

function declaredIn(side: Side, routePrefix: string): Map<string, Declared> {
  const declared = new Map<string, Declared>();
  for (const { path, text } of side.files) {
    const setup = nearestSetup(side.setups, path);
    for (const source of parseSource(text)) {
      for (const method of source.methods) {
        if (
          source.name.length > MAX_NAME_LENGTH ||
          method.name.length > MAX_NAME_LENGTH ||
          method.name === ""
        ) {
          continue;
        }
        const key = `${source.name}\0${method.name}`;
        const entry = declared.get(key) ?? {
          className: source.name,
          methodKey: method.name,
          bodies: [],
          groups: [],
        };
        entry.bodies.push(
          codeOf(text.slice(method.start, method.end)) +
            (method.routes.length > 0 ? controllerOf(source) : ""),
        );
        if (method.routes.length > 0) {
          entry.groups = distinct([
            ...entry.groups,
            ...routeGroups(source, method.routes, setup, routePrefix),
          ]);
        }
        declared.set(key, entry);
      }
    }
  }
  for (const entry of declared.values()) {
    entry.bodies.sort();
  }
  return declared;
}

/** Where the controller mounts its handlers: part of each one's route. */
const controllerOf = ({ controller }: SourceClass) =>
  JSON.stringify(controller, (_key, value) =>
    typeof value === "symbol" ? String(value) : value,
  );

const distinct = (groups: RouteGroup[]) => [
  ...new Map(groups.map((group) => [JSON.stringify(group), group])).values(),
];

const CLOSING = new Set([
  ts.SyntaxKind.CloseParenToken,
  ts.SyntaxKind.CloseBracketToken,
  ts.SyntaxKind.CloseBraceToken,
]);

/**
 * A method's code without what a formatter or a comment changes: its tokens,
 * strings by their value, no trailing commas, no semicolons.
 */
export function codeOf(method: string): string {
  const file = ts.createSourceFile(
    "method.ts",
    `class C {${method}\n}`,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const tokens: Array<{ kind: ts.SyntaxKind; text: string }> = [];
  const visit = (node: ts.Node) => {
    if (
      node.kind >= ts.SyntaxKind.FirstJSDocNode &&
      node.kind <= ts.SyntaxKind.LastJSDocNode
    ) {
      return;
    }
    const children = node.getChildren(file);
    if (children.length > 0) {
      children.forEach(visit);
      return;
    }
    const text = ts.isStringLiteral(node)
      ? JSON.stringify(node.text)
      : node.getText(file);
    if (text === "" || node.kind === ts.SyntaxKind.SemicolonToken) {
      return;
    }
    if (
      CLOSING.has(node.kind) &&
      tokens.at(-1)?.kind === ts.SyntaxKind.CommaToken
    ) {
      tokens.pop();
    }
    tokens.push({ kind: node.kind, text });
  };
  visit(file);
  return tokens.map(({ text }) => text).join("\u0001");
}
