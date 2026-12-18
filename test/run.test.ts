import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, IncomingMessage, Server } from "node:http";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * The built action in a child process, over a real repository and a server
 * that stands in for both GitHub's token endpoint and the API.
 * `npm run build` first: what is tested is the file GitHub would run.
 */
const ACTION = resolve("dist/index.js");

let directory: string;
let server: Server;
let origin: string;
let received: Array<{
  path: string;
  headers: IncomingMessage["headers"];
  body: any;
}>;
let answers: Array<{ status: number; body: object }>;

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).trim();
const write = (cwd: string, path: string, text: string) => {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), text);
};

/** A base, a pull request, and the merge of both that GitHub checks out. */
function repository(name: string, files: Record<string, string>) {
  const cwd = join(directory, name);
  mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "main");
  write(cwd, "src/main.ts", "app.setGlobalPrefix('api');");
  write(
    cwd,
    "src/orders.controller.ts",
    "@Controller('orders') export class OrdersController { @Post() create() { return 1; } @Get() list() { return 1; } }",
  );
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "base");
  git(cwd, "checkout", "-qb", "feature");
  for (const [path, text] of Object.entries(files)) {
    write(cwd, path, text);
  }
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "change", "--allow-empty");
  git(cwd, "checkout", "-q", "main");
  // Landed meanwhile on the base: not this pull request's.
  write(
    cwd,
    "src/other.service.ts",
    "@Injectable() export class OtherService { run() {} }",
  );
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "meanwhile");
  git(cwd, "merge", "-q", "--no-ff", "-m", "merge", "feature");
  return { cwd, sha: git(cwd, "rev-parse", "HEAD") };
}

const changed = {
  "src/orders.controller.ts":
    "@Controller('orders') export class OrdersController { @Post() create() { return 2; } @Get() list() { return 1; } }",
};

function run(
  { cwd, sha }: { cwd: string; sha: string },
  env: Record<string, string | undefined> = {},
  pull: object = {},
): Promise<{ code: number | null; log: string }> {
  const event = join(directory, "event.json");
  writeFileSync(
    event,
    JSON.stringify({
      pull_request: {
        state: "open",
        head: { repo: { id: 1 } },
        base: { repo: { id: 1 } },
        ...pull,
      },
    }),
  );
  return new Promise((done) => {
    let log = "";
    const child = spawn(process.execPath, [ACTION], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: event,
        GITHUB_WORKSPACE: cwd,
        GITHUB_SHA: sha,
        ACTIONS_ID_TOKEN_REQUEST_URL: `${origin}/token?api-version=2`,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner",
        "INPUT_API-URL": origin,
        "INPUT_ROUTE-PREFIX": "",
        ...env,
      },
    });
    child.stdout.on("data", (chunk) => (log += chunk));
    child.stderr.on("data", (chunk) => (log += chunk));
    child.on("close", (code) => done({ code, log }));
  });
}

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "observe-action-"));
  server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      if (request.url!.startsWith("/token")) {
        const asked = new URL(request.url!, origin).searchParams;
        response.end(
          JSON.stringify({ value: `signed-for-${asked.get("audience")}` }),
        );
        return;
      }
      received.push({
        path: request.url!,
        headers: request.headers,
        body: JSON.parse(text),
      });
      const { status, body } = answers.shift() ?? {
        status: 200,
        body: { outcomes: ["posted"] },
      };
      response.statusCode = status;
      response.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
  rmSync(directory, { recursive: true, force: true });
});

beforeEach(() => {
  received = [];
  answers = [];
});

describe("the action", { timeout: 30_000 }, () => {
  it("sends what the pull request changes, under GitHub's word for it", async () => {
    const { code, log } = await run(repository("sends", changed));

    expect(received).toHaveLength(1);
    expect(received[0]!.path).toBe("/github/pull-impact");
    expect(received[0]!.headers.authorization).toBe(
      "Bearer signed-for-nestjs-observe-pull-impact",
    );
    expect(received[0]!.body).toEqual({
      methods: [
        {
          className: "OrdersController",
          methodKey: "create",
          change: "changed",
          groups: [
            { routes: [{ method: "POST", path: "/api/orders" }] },
            { routes: [{ method: "POST", path: "/orders" }] },
          ],
        },
      ],
      leftOut: 0,
    });
    expect(log).toContain("::notice::Commented on the pull request.");
    expect(code).toBe(0);
  });

  it("fetches the base when the checkout has one commit", async () => {
    const { cwd, sha } = repository("origin", changed);
    git(cwd, "config", "uploadpack.allowAnySHA1InWant", "true");
    const shallow = join(directory, "shallow");
    git(directory, "clone", "-q", "--depth=1", `file://${cwd}`, shallow);
    await run({ cwd: shallow, sha });
    expect(received[0]!.body.methods).toHaveLength(1);
  });

  it("says what to set when the base cannot be had", async () => {
    const { cwd, sha } = repository("gone", changed);
    const alone = join(directory, "alone");
    git(directory, "clone", "-q", "--depth=1", `file://${cwd}`, alone);
    git(alone, "remote", "remove", "origin");
    const { code, log } = await run({ cwd: alone, sha });
    expect(log).toContain("fetch-depth: 2");
    expect(received).toEqual([]);
    expect(code).toBe(0);
  });

  it("also calls with nothing to name, for a comment that has to go", async () => {
    answers = [{ status: 200, body: { outcomes: ["withdrawn"] } }];
    const { log } = await run(repository("nothing", { "README.md": "words" }));
    expect(received[0]!.body).toEqual({ methods: [], leftOut: 0 });
    expect(log).toContain("Deleted the comment.");
  });

  it.each([
    [
      "a fork's pull request",
      {},
      { head: { repo: { id: 2 } } },
      "comes from a fork",
    ],
    ["a closed one", {}, { state: "closed" }, "is not open"],
    [
      "pull_request_target",
      { GITHUB_EVENT_NAME: "pull_request_target" },
      {},
      "is not supported",
    ],
    [
      "a run without an identity token",
      { ACTIONS_ID_TOKEN_REQUEST_URL: undefined },
      {},
      "id-token: write",
    ],
  ])("sends nothing for %s", async (name, env, pull, said) => {
    const { code, log } = await run(
      repository(name.replace(/\W/g, "-"), changed),
      env,
      pull,
    );
    expect(log).toContain(said);
    expect(received).toEqual([]);
    expect(code).toBe(0);
  });

  it("tries once more when the API fails, and never fails the run", async () => {
    answers = [
      { status: 503, body: {} },
      { status: 503, body: { message: "Busy\n::error::not a command" } },
    ];
    const { code, log } = await run(repository("fails", changed));
    expect(received).toHaveLength(2);
    expect(log).toContain("::warning::Observe answered 503: Busy ::error::");
    expect(log).not.toMatch(/^::error::/m);
    expect(code).toBe(0);
  });

  it("keeps the token to itself and to https", async () => {
    const { log } = await run(repository("plain", changed), {
      "INPUT_API-URL": "http://observe.example.test",
    });
    expect(log).toContain("has to start with https://");
    expect(log).not.toContain("signed-for");
  });
});
