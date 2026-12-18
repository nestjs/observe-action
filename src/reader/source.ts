import ts from "typescript";

/**
 * Reads a TypeScript file for the classes and methods the Observe agent
 * traces by name. Syntax only: no type checker, no other file, and nothing
 * read here leaves the machine but the class names and route paths that
 * `describeRequest` in insights.ts lists.
 */

export interface RouteDecorator {
  /** `ALL` for `@All()`. */
  httpMethod: string;
  /** Null when a path is not a literal this file can tell. */
  paths: string[] | null;
  versions: Versions;
}

/** The versions a decorator names; undefined when it names none, null when they cannot be read. */
export type Versions =
  Array<string | typeof VERSION_NEUTRAL> | null | undefined;
export const VERSION_NEUTRAL = Symbol("VERSION_NEUTRAL");

export interface SourceMethod {
  name: string;
  /** Offset the line above the method is placed at: its first decorator or modifier. */
  start: number;
  nameStart: number;
  nameEnd: number;
  /** Offset right after the method's closing brace. */
  end: number;
  routes: RouteDecorator[];
}

export interface SourceClass {
  name: string;
  controller: { paths: string[] | null; versions: Versions } | null;
  /** The class has `#private` members, which the agent cannot see nested calls through. */
  hasPrivateNames: boolean;
  methods: SourceMethod[];
}

const ROUTE_DECORATORS: Record<string, string> = {
  Get: "GET",
  Post: "POST",
  Put: "PUT",
  Patch: "PATCH",
  Delete: "DELETE",
  Options: "OPTIONS",
  Head: "HEAD",
  All: "ALL",
  Sse: "GET",
};

/** Classes the agent never traces a method of: data and wiring, not code that runs. */
const DATA_DECORATORS = new Set([
  "Module",
  "Entity",
  "ViewEntity",
  "ChildEntity",
  "Schema",
  "ObjectType",
  "InputType",
  "ArgsType",
  "InterfaceType",
]);

export function parseSource(text: string): SourceClass[] {
  const file = ts.createSourceFile(
    "file.ts",
    text,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  const constants = stringConstants(file);
  const classes: SourceClass[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isClassDeclaration(node) && node.name) {
      const parsed = parseClass(node, file, constants);
      if (parsed) {
        classes.push(parsed);
      }
    }
    // Into namespaces and functions (mixins), not into method bodies' types.
    ts.forEachChild(node, visit);
  };
  visit(file);
  return classes;
}

function parseClass(
  node: ts.ClassDeclaration,
  file: ts.SourceFile,
  constants: Constants,
): SourceClass | null {
  const decorators = decoratorsOf(node);
  if (decorators.some(({ name }) => DATA_DECORATORS.has(name))) {
    return null;
  }
  const controller = decorators.find(({ name }) => name === "Controller");
  const methods: SourceMethod[] = [];
  let hasPrivateNames = false;
  for (const member of node.members) {
    if (member.name && ts.isPrivateIdentifier(member.name)) {
      hasPrivateNames = true;
      continue;
    }
    // Signatures have no body. Getters, constructors and arrow-function
    // fields are not methods here, and the agent does not trace them.
    if (!ts.isMethodDeclaration(member) || !member.body) {
      continue;
    }
    if (
      member.modifiers?.some(
        (modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword,
      ) ||
      !(ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
    ) {
      continue;
    }
    const own = decoratorsOf(member);
    const versions = own.find(({ name }) => name === "Version");
    methods.push({
      name: member.name.text,
      start: member.getStart(file),
      nameStart: member.name.getStart(file),
      nameEnd: member.name.getEnd(),
      end: member.getEnd(),
      routes: controller
        ? own.flatMap(({ name, args }) => {
            const httpMethod = Object.hasOwn(ROUTE_DECORATORS, name)
              ? ROUTE_DECORATORS[name]
              : undefined;
            return httpMethod
              ? [
                  {
                    httpMethod,
                    paths: readPaths(args[0], constants),
                    versions: versions
                      ? readVersions(versions.args[0], constants)
                      : undefined,
                  },
                ]
              : [];
          })
        : [],
    });
  }
  if (methods.length === 0) {
    return null;
  }
  return {
    name: node.name!.text,
    controller: controller
      ? readController(controller.args[0], constants)
      : null,
    hasPrivateNames,
    methods,
  };
}

type Constants = Map<string, string>;

/** `const PATH = 'orders'` at the top of the file, for decorators that use it. */
function stringConstants(file: ts.SourceFile): Constants {
  const constants: Constants = new Map();
  for (const statement of file.statements) {
    if (
      ts.isVariableStatement(statement) &&
      statement.declarationList.flags & ts.NodeFlags.Const
    ) {
      for (const { name, initializer } of statement.declarationList
        .declarations) {
        const value = initializer && literalText(initializer);
        if (ts.isIdentifier(name) && value !== undefined) {
          constants.set(name.text, value);
        }
      }
    }
  }
  return constants;
}

function decoratorsOf(
  node: ts.HasDecorators,
): Array<{ name: string; args: readonly ts.Expression[] }> {
  return (ts.getDecorators(node) ?? []).flatMap(({ expression }) => {
    const call = ts.isCallExpression(expression) ? expression : null;
    const callee = call ? call.expression : expression;
    const name = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : null;
    return name ? [{ name, args: call?.arguments ?? [] }] : [];
  });
}

function readController(
  argument: ts.Expression | undefined,
  constants: Constants,
): NonNullable<SourceClass["controller"]> {
  if (argument && ts.isObjectLiteralExpression(argument)) {
    const properties = new Map<string, ts.Expression>();
    for (const property of argument.properties) {
      if (!ts.isPropertyAssignment(property)) {
        // A spread or a shorthand: either could be the path.
        return { paths: null, versions: null };
      }
      if (ts.isIdentifier(property.name)) {
        properties.set(property.name.text, property.initializer);
      }
    }
    const version = properties.get("version");
    return {
      paths: readPaths(properties.get("path"), constants),
      versions: version ? readVersions(version, constants) : undefined,
    };
  }
  return { paths: readPaths(argument, constants), versions: undefined };
}

function readPaths(
  argument: ts.Expression | undefined,
  constants: Constants,
): string[] | null {
  if (!argument) {
    return [""];
  }
  return readList(argument, (item) => textOf(item, constants));
}

function readVersions(
  argument: ts.Expression | undefined,
  constants: Constants,
): Versions {
  if (!argument) {
    return undefined;
  }
  return readList<string | typeof VERSION_NEUTRAL>(argument, (item) =>
    ts.isIdentifier(item) && item.text === "VERSION_NEUTRAL"
      ? VERSION_NEUTRAL
      : textOf(item, constants),
  );
}

function readList<T>(
  argument: ts.Expression,
  read: (item: ts.Expression) => T | undefined,
): T[] | null {
  const items = ts.isArrayLiteralExpression(argument)
    ? [...argument.elements]
    : [argument];
  const values = items.map(read);
  return values.every((value) => value !== undefined) ? (values as T[]) : null;
}

function textOf(node: ts.Expression, constants: Constants): string | undefined {
  return ts.isIdentifier(node) ? constants.get(node.text) : literalText(node);
}

function literalText(node: ts.Expression): string | undefined {
  const inner = ts.isAsExpression(node) ? node.expression : node;
  return ts.isStringLiteralLike(inner) ? inner.text : undefined;
}

/** How main.ts sets up routing, as far as its source says. */
export interface RoutingSetup {
  globalPrefix: string | null;
  /** URI versioning, when it is on: the only kind that changes the path. */
  versioning: {
    prefix: string;
    defaultVersions: Array<string | typeof VERSION_NEUTRAL>;
  } | null;
}

export function parseRoutingSetup(text: string): RoutingSetup {
  const file = ts.createSourceFile(
    "main.ts",
    text,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  const constants = stringConstants(file);
  const setup: RoutingSetup = { globalPrefix: null, versioning: null };
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression)
    ) {
      const method = node.expression.name.text;
      const argument = node.arguments[0];
      if (method === "setGlobalPrefix" && argument) {
        setup.globalPrefix = textOf(argument, constants) ?? null;
      } else if (method === "enableVersioning") {
        setup.versioning = readVersioning(argument, constants);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return setup;
}

function readVersioning(
  argument: ts.Expression | undefined,
  constants: Constants,
): RoutingSetup["versioning"] {
  const versioning: NonNullable<RoutingSetup["versioning"]> = {
    prefix: "v",
    defaultVersions: [],
  };
  if (!argument || !ts.isObjectLiteralExpression(argument)) {
    // Nest's own default is URI versioning.
    return versioning;
  }
  for (const property of argument.properties) {
    if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) {
      continue;
    }
    const value = property.initializer;
    if (property.name.text === "type") {
      if (!ts.isPropertyAccessExpression(value) || value.name.text !== "URI") {
        return null;
      }
    } else if (property.name.text === "prefix") {
      versioning.prefix =
        value.kind === ts.SyntaxKind.FalseKeyword
          ? ""
          : (textOf(value, constants) ?? "v");
    } else if (property.name.text === "defaultVersion") {
      versioning.defaultVersions = readVersions(value, constants) ?? [];
    }
  }
  return versioning;
}
