import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { changesBetween } from "./changes.js";
import { readPullRequest, SetupError } from "./repository.js";

/** What GitHub makes the token out to; the API accepts no other. */
const AUDIENCE = "nestjs-observe-pull-impact";
const TIMEOUT_MS = 60_000;
const RETRY_MS = 5_000;

const SAID: Record<string, string> = {
  posted: "Commented on the pull request.",
  updated: "Updated the comment on the pull request.",
  withdrawn:
    "Nothing this pull request changes has production data any more. Deleted the comment.",
  nothing: "Nothing this pull request changes has production data. No comment.",
  "not-connected":
    "No Observe project is connected to this repository. Connect it under GitHub in the project's settings.",
  plan: "The Observe project's plan does not include this.",
  closed: "The pull request is not open. No comment.",
  fork: "The pull request comes from a fork. No comment.",
  public:
    "This repository is public, where Observe posts no names or numbers unless a project Admin turns full details on in the project's settings. No comment.",
  superseded: "A newer run has already commented.",
  dismissed: "Somebody deleted the comment, so it is not written again.",
  refused:
    "GitHub did not let the Observe app comment. Is the conversation locked?",
};

/** One line, so that nothing read from the repository can start a workflow command. */
const oneLine = (text: string) => text.replace(/[\r\n]+/g, " ");
const notice = (text: string) => console.log(`::notice::${oneLine(text)}`);
const warning = (text: string) => console.log(`::warning::${oneLine(text)}`);

const input = (name: string) =>
  (process.env[`INPUT_${name.toUpperCase()}`] ?? "").trim();

async function main() {
  const env = process.env;
  if (env.GITHUB_EVENT_NAME !== "pull_request") {
    notice(
      "This only works in a workflow that runs on pull_request. pull_request_target is not supported.",
    );
    return;
  }
  const event = JSON.parse(
    await readFile(env.GITHUB_EVENT_PATH ?? "", "utf8").catch(() => "{}"),
  );
  const pull = event.pull_request;
  if (pull && pull.head?.repo?.id !== pull.base?.repo?.id) {
    notice(SAID.fork!);
    return;
  }
  if (pull && pull.state !== "open") {
    notice(SAID.closed!);
    return;
  }
  if (
    !env.ACTIONS_ID_TOKEN_REQUEST_URL ||
    !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  ) {
    warning(
      "GitHub gave this run no identity token. Add `permissions: { contents: read, id-token: write }` to the job. Runs that Dependabot starts may never get one.",
    );
    return;
  }

  const { base, head } = await readPullRequest(
    env.GITHUB_WORKSPACE ?? process.cwd(),
    env.GITHUB_SHA ?? "",
  );
  const changes = changesBetween(base, head, input("route-prefix"));
  console.log("::group::Sent to Observe: names, and nothing else of the code");
  console.log(JSON.stringify(changes));
  console.log("::endgroup::");

  // Also with nothing to name: an earlier commit's comment may have to go.
  const response = await send(changes);
  if (!response.ok) {
    const { message } = (await response.json().catch(() => ({}))) as {
      message?: unknown;
    };
    warning(
      `Observe answered ${response.status}${typeof message === "string" ? `: ${message}` : ""}. No comment was written.`,
    );
    return;
  }
  const { outcomes } = (await response.json()) as { outcomes: string[] };
  for (const outcome of new Set(outcomes)) {
    notice(SAID[outcome] ?? `Observe answered: ${outcome}`);
  }
}

async function send(changes: object): Promise<Response> {
  const url = new URL("/github/pull-impact", input("api-url"));
  if (
    url.protocol !== "https:" &&
    !["localhost", "127.0.0.1"].includes(url.hostname)
  ) {
    throw new SetupError("api-url has to start with https://.");
  }
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: "POST",
        redirect: "error",
        headers: {
          // Asked for each time: GitHub's tokens last minutes.
          authorization: `Bearer ${await identityToken()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(changes),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status < 500 || attempt === 2) {
        return response;
      }
    } catch (error) {
      if (attempt === 2) {
        throw error;
      }
    }
    await sleep(RETRY_MS);
  }
}

async function identityToken(): Promise<string> {
  const url = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL!);
  url.searchParams.set("audience", AUDIENCE);
  const response = await fetch(url, {
    headers: {
      authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
  const { value } = (await response.json()) as { value?: unknown };
  if (!response.ok || typeof value !== "string") {
    throw new Error(`GitHub answered ${response.status} to a token request`);
  }
  // Never in the log, whatever prints it.
  console.log(`::add-mask::${value}`);
  return value;
}

// A comment that could not be written is no reason to stop a merge.
main()
  .catch((error: unknown) => {
    warning(
      error instanceof SetupError
        ? error.message
        : `The pull request's production numbers could not be posted: ${error instanceof Error ? error.message : String(error)}`,
    );
  })
  // Connections kept open for a next request would hold the job for seconds.
  .finally(() => process.stdout.write("", () => process.exit(0)));
