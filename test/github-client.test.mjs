import assert from "node:assert/strict";
import test from "node:test";

import { Log } from "../scripts/lib/log.mjs";
import { ProfileCollector } from "../scripts/lib/sources/collector.mjs";
import { GitHubClient } from "../scripts/lib/sources/github.mjs";
import { fakeGitHub, LOGIN, NOW } from "./fake-github.mjs";

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });

function client(t, answers, { token } = {}) {
  const waits = [];
  const warnings = [];
  let clock = 1_000_000;
  t.mock.method(globalThis, "fetch", async () => answers.shift());
  const github = new GitHubClient({
    token,
    log: { detail() {}, warn: (m) => warnings.push(m) },
    now: () => clock,
    sleep: async (ms) => { waits.push(ms); clock += ms; },
  });
  return { github, waits, warnings };
}

test("waits out each kind of rate limit, capped", async (t) => {
  const { github, waits } = client(t, [
    json(403, {}, { "retry-after": "5" }),
    json(403, { message: "You have exceeded a secondary rate limit." }),
    json(200, { ok: 1 }),
    json(403, {}, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "99999" }),
    json(429, {}, { "retry-after": "3600" }),
    json(200, { ok: 2 }),
  ]);

  assert.deepEqual(await github.get("/repos/a/b"), { ok: 1 });
  assert.deepEqual(await github.get("/repos/a/b"), { ok: 2 });
  assert.deepEqual(waits, [5000, 60000, 90000, 90000]);
});

test("gives up after three rate-limited attempts", async (t) => {
  const limited = () => json(403, { message: "abuse detection" }, { "retry-after": "1" });
  const { github, waits } = client(t, [limited(), limited(), limited()]);

  await assert.rejects(github.get("/repos/a/b"), /Refusing to render/);
  assert.equal(waits.length, 2);
});

test("logs GitHub's message for a 403 that is not a rate limit, without retrying", async (t) => {
  const { github, waits, warnings } = client(t, [
    json(403, { message: "Resource not accessible by integration" }, { "x-ratelimit-remaining": "900" }),
  ]);

  assert.equal(await github.get("/repos/a/b"), null);
  assert.deepEqual(waits, []);
  assert.match(warnings[0], /Resource not accessible by integration/);
});

test("spaces search requests made with a token", async (t) => {
  const { github, waits } = client(t, [json(200, {}), json(200, {}), json(200, {})], { token: "x" });

  await github.get("/search/commits?q=a");
  await github.get("/repos/a/b");
  await github.get("/search/issues?q=a");

  assert.deepEqual(waits, [2100]);
});

test("annotates a failed pull request search and pinned query without failing", async (t) => {
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(line));
  t.mock.method(console, "warn", () => {});
  const previous = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = "true";
  t.after(() => {
    if (previous === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = previous;
  });

  const github = fakeGitHub({ pinnedOn: new Error("denied") });
  const get = github.get;
  github.get = async (path) => {
    if (path.startsWith("/search/issues")) throw new Error("forbidden");
    return get(path);
  };
  const log = new Log();
  log.step = () => {};
  log.detail = () => {};
  const data = await new ProfileCollector({ github, npm: {}, log, now: () => NOW })
    .collect({ login: LOGIN, projects: [], quickAccess: {} });

  assert.equal(data.prsMerged, 0);
  const annotations = lines.filter((l) => String(l).startsWith("::warning::"));
  assert.equal(annotations.length, 2);
  assert.match(annotations.join(), /denied[\s\S]*forbidden/);
});
