import { describe, expect, it } from "vitest";
import {
  changesBetween,
  codeOf,
  isSource,
  MAX_METHODS,
  Side,
} from "../src/changes.js";
import { setupsOf } from "../src/reader/setup.js";

const MAIN = `app.setGlobalPrefix('api');`;
const side = (files: Record<string, string>, main = MAIN): Side => ({
  files: Object.entries(files).map(([path, text]) => ({ path, text })),
  setups: setupsOf([{ path: "src/main.ts", text: main }]),
});
const service = (body: string, name = "OrdersService") =>
  `@Injectable() export class ${name} { ${body} }`;
const compare = (
  before: Record<string, string>,
  after: Record<string, string>,
) => changesBetween(side(before), side(after), "").methods;
const said = (before: Record<string, string>, after: Record<string, string>) =>
  compare(before, after).map(
    ({ className, methodKey, change }) => `${change} ${className}.${methodKey}`,
  );

describe("what a pull request changes", () => {
  it("names the methods whose own code differs", () => {
    expect(
      said(
        {
          "a.ts": service(
            "same() { return 1; } edited() { return 1; } gone() {}",
          ),
        },
        {
          "a.ts": service(
            "added() {} same() { return 1; } edited() { return 2; }",
          ),
        },
      ),
    ).toEqual([
      "changed OrdersService.edited",
      "removed OrdersService.gone",
      "new OrdersService.added",
    ]);
  });

  it("does not count a method that only calls changed code", () => {
    expect(
      said(
        { "a.ts": service("a() { return this.b(); } b() { return 1; }") },
        { "a.ts": service("a() { return this.b(); } b() { return 2; }") },
      ),
    ).toEqual(["changed OrdersService.b"]);
  });

  it("does not count a class that moved, or a formatted file", () => {
    expect(
      said(
        { "a.ts": service("a(x: string) { return f('x', { b: 1 }); }") },
        {
          "b/c.ts": service(`
            /** Says more. */
            a(
              x: string,
            ) {
              // why
              return f("x", { b: 1, })
            }`),
        },
      ),
    ).toEqual([]);
  });

  it("sends a handler's routes as production spells them, and as it will", () => {
    const controller = (path: string, body = "1") =>
      `@Controller('orders') class OrdersController { @Post('${path}') create() { return ${body}; } }`;
    expect(
      compare({ "a.ts": controller("") }, { "a.ts": controller("place") }),
    ).toEqual([
      {
        className: "OrdersController",
        methodKey: "create",
        change: "changed",
        groups: [
          { routes: [{ method: "POST", path: "/api/orders" }] },
          { routes: [{ method: "POST", path: "/orders" }] },
          { routes: [{ method: "POST", path: "/api/orders/place" }] },
          { routes: [{ method: "POST", path: "/orders/place" }] },
        ],
      },
    ]);
  });

  it("counts every handler of a controller that moved, and no other method", () => {
    const controller = (path: string) =>
      `@Controller('${path}') class A { @Get() list() {} helper() {} }`;
    expect(
      said({ "a.ts": controller("a") }, { "a.ts": controller("b") }),
    ).toEqual(["changed A.list"]);
  });

  it("reads each application's own prefix", () => {
    const setups = setupsOf([
      { path: "apps/a/src/main.ts", text: "app.setGlobalPrefix('a')" },
      { path: "apps/b/src/main.ts", text: "app.setGlobalPrefix('b')" },
    ]);
    const { methods } = changesBetween(
      { files: [], setups },
      {
        files: [
          {
            path: "apps/b/src/x/x.controller.ts",
            text: "@Controller('x') class X { @Get() get() {} }",
          },
        ],
        setups,
      },
      "",
    );
    expect(methods[0]!.groups![0]!.routes[0]!.path).toBe("/b/x");
  });

  it("keeps what runs in production when not all of it fits", () => {
    const many = (n: number, prefix: string) =>
      Array.from({ length: n }, (_, i) => `${prefix}${i}() {}`).join(" ");
    const { methods, leftOut } = changesBetween(
      side({ "a.ts": service("old() { return 1; }") }),
      side({
        "a.ts": service(`${many(MAX_METHODS + 5, "n")} old() { return 2; }`),
      }),
      "",
    );
    expect(methods).toHaveLength(MAX_METHODS);
    expect(leftOut).toBe(6);
    expect(methods[0]).toMatchObject({ change: "changed", methodKey: "old" });
  });

  it("stays under the size the API reads", () => {
    const handlers = (value: number) =>
      Array.from(
        { length: 150 },
        (_, i) =>
          `@Get(['${"a".repeat(200)}${i}', '${"b".repeat(200)}${i}']) get${i}() { return ${value}; }`,
      ).join(" ");
    const changes = changesBetween(
      side({ "a.ts": `@Controller('x') class X { ${handlers(1)} }` }),
      side({ "a.ts": `@Controller('x') class X { ${handlers(2)} }` }),
      "",
    );
    expect(Buffer.byteLength(JSON.stringify(changes))).toBeLessThan(100_000);
    expect(changes.methods.length).toBeGreaterThan(50);
    expect(changes.methods.length + changes.leftOut).toBe(150);
    expect(changes.leftOut).toBeGreaterThan(0);
  });

  it("sends names and nothing else", () => {
    const text = JSON.stringify(
      changesBetween(
        side({ "secret/a.ts": service("a() { return 'before'; }") }),
        side({ "secret/a.ts": service("a() { return 'after'; } // note") }),
        "",
      ),
    );
    expect(text).toBe(
      '{"methods":[{"className":"OrdersService","methodKey":"a","change":"changed"}],"leftOut":0}',
    );
  });
});

describe("a method's code", () => {
  it.each([
    ["a() { return 1 }", "a() { return 2 }"],
    ["a() { return 'x y' }", "a() { return 'x  y' }"],
    ["a() { return `x ${b}` }", "a() { return `x  ${b}` }"],
    ["a() { return /x/g }", "a() { return /x/ }"],
    ["a() {}", "async a() {}"],
    ["@Get() a() {}", "@Get('b') a() {}"],
    ["a(x: string) {}", "a(x?: string) {}"],
    ["a() { return b - c }", "a() { return b + c }"],
  ])("tells %s from %s", (one, other) => {
    expect(codeOf(one)).not.toBe(codeOf(other));
  });
});

it("leaves tests, types and built files out", () => {
  const paths = [
    "src/a.service.ts",
    "apps/api/src/coverage/coverage.service.ts",
    "src/a.service.spec.ts",
    "src/a.d.ts",
    "test/app.e2e-spec.ts",
    "src/test/helpers.ts",
    "dist/a.ts",
    "apps/api/dist/a.ts",
    "src/a.tsx",
  ];
  expect(paths.filter(isSource)).toEqual([
    "src/a.service.ts",
    "apps/api/src/coverage/coverage.service.ts",
  ]);
});
