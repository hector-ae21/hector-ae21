import assert from "node:assert/strict";
import test from "node:test";

import { HeaderTable } from "../scripts/lib/pages/header.mjs";
import { LatelyTable } from "../scripts/lib/pages/lately-table.mjs";
import { ProfileCollector } from "../scripts/lib/sources/collector.mjs";
import { GitHubClient } from "../scripts/lib/sources/github.mjs";
import { escapeUntrusted } from "../scripts/lib/text.mjs";
import { commit, fakeGitHub, LOGIN, NOW, repository } from "./fake-github.mjs";

const mine = (name, date, extra) => repository(`${LOGIN}/${name}`, { commits: [commit(date)], ...extra });
const day = (n) => `2026-12-${String(n).padStart(2, "0")}T10:00:00Z`;

const quickAccess = (extra = {}) => ({
  rows: [{ id: "university" }, { id: "personal" }],
  pinned: [],
  exclude: [],
  recentCount: 5,
  ...extra,
});

async function collect(world, profile = {}) {
  const warnings = [];
  const github = fakeGitHub(world);
  const collector = new ProfileCollector({
    github,
    npm: {},
    log: { step() {}, detail() {}, warn: (m) => warnings.push(m) },
    now: () => NOW,
  });
  const data = await collector.collect({
    login: LOGIN, projects: [], quickAccess: quickAccess(), ...profile,
  });
  return { data, warnings, calls: github.calls };
}

const links = { repo: (n) => `https://github.com/${n}`, inlinePicture: () => "LOCK" };

function header(pinned, data) {
  return new HeaderTable({
    profile: { login: LOGIN, nav: { sections: [] }, quickAccess: quickAccess({ pinned }) },
    data,
    links,
    log: { warn() {} },
  }).render("BANNER");
}

test("padlocks only the pinned entries that are not public", async () => {
  const pinned = [
    { repo: `${LOGIN}/open`, row: "personal" },
    { repo: "someone/secret", row: "personal" },
    { repo: "someone/gone", row: "personal" },
  ];
  const world = { repos: [mine("open", day(1)), repository("someone/secret", { private: true })] };
  const { data, warnings } = await collect(world, { quickAccess: quickAccess({ pinned }) });

  assert.deepEqual(data.locked, ["someone/secret", "someone/gone"]);
  assert.equal(warnings.filter((w) => w.includes("someone/gone")).length, 1);
  const html = header(pinned, data);
  assert.doesNotMatch(html, /LOCK <a href="https:\/\/github\.com\/hector-ae21\/open"/);
  assert.match(html, /LOCK <a href="https:\/\/github\.com\/someone\/secret"/);
  assert.match(html, /LOCK <a href="https:\/\/github\.com\/someone\/gone"/);
});

test("fills the automatic entries by own commit, skipping listed, pinned, excluded and archived", async () => {
  const repos = [
    mine("Pinned-Here", day(20)),
    mine("renamed-new", day(19), { renamedFrom: `${LOGIN}/renamed-old` }),
    mine("Pinned-On-GitHub", day(18)),
    mine("excluded", day(17)),
    mine("archived", day(16), { archived: true }),
    repository("didactika/newer", { commits: [commit(day(21))] }),
    mine("bot-pushed", day(2), { pushed_at: day(25) }),
    mine("merge-only-recently", day(1), {
      commits: [commit(day(24), "Merge pull request", { merge: true }), commit(day(1))],
    }),
    ...[11, 12, 13, 14, 15].map((n) => mine(`r${n}`, day(n))),
  ];
  const { data } = await collect(
    { repos, search: ["didactika/newer"], pinnedOn: [`${LOGIN}/pinned-on-github`] },
    {
      quickAccess: quickAccess({
        pinned: [{ repo: `${LOGIN}/pinned-here`, row: "personal" }, { repo: `${LOGIN}/renamed-old`, row: "personal" }],
        exclude: [`${LOGIN}/EXCLUDED`],
      }),
    },
  );

  assert.deepEqual(data.recent.map((r) => r.label), ["r15", "r14", "r13", "r12", "r11"]);
});

test("a failed pinned-items query is a warning and excludes nothing", async () => {
  const { data, warnings } = await collect({ repos: [mine("a", day(1))], pinnedOn: new Error("boom") });

  assert.equal(data.recent.length, 1);
  assert.ok(warnings.some((w) => w.includes("boom")));
});

test("discovers own and organisation repositories beyond Commit Search, counting only attributed ones", async () => {
  const repos = [
    mine("old", "2020-05-01T00:00:00Z"),
    repository("didactika/old", { commits: [commit("2020-05-01T00:00:00Z")] }),
    repository("didactika/untouched"),
    repository("third/party", { commits: [commit(day(1))] }),
    mine("private-one", day(1), { private: true }),
  ];
  const { data, calls } = await collect(
    { repos, search: ["third/party"] },
    { nav: { organizations: { path: [{ url: "https://github.com/didactika" }] } } },
  );

  assert.deepEqual(data.repos.map((r) => r.full_name).sort(),
    ["didactika/old", `${LOGIN}/old`, "third/party"]);
  assert.ok(!calls.some((c) => c.startsWith("/repos/didactika/untouched/stats")));
  assert.ok(!JSON.stringify(data).includes("private-one"));
});

test("counts from the commit listing when statistics stay unavailable", async () => {
  const commits = [
    commit("2026-12-20T00:00:00Z"),
    commit("2026-12-19T23:59:59Z"),
    commit("2026-12-18T10:00:00Z", "Merge", { merge: true }),
  ];
  const repos = [repository(`${LOGIN}/cold`, { commits })];
  const world = { repos, stats: { [`${LOGIN}/cold`]: null }, totals: { [`${LOGIN}/cold`]: 10 } };
  const { data } = await collect(world);

  assert.equal(data.commitsTotal, 2);
  const weeks = data.timeline.filter((w) => w.total).map((w) => [new Date(w.week * 1000).toISOString(), w.total]);
  assert.deepEqual(weeks, [["2026-12-13T00:00:00.000Z", 1], ["2026-12-20T00:00:00.000Z", 1]]);
});

test("stops the run when the fallback fails too", async () => {
  const world = { repos: [mine("cold", day(1))], stats: { [`${LOGIN}/cold`]: null } };

  await assert.rejects(collect(world), /Refusing to render/);
});

test("charts the last 30 days and lists the latest repositories", async () => {
  const repos = [
    mine("busy", day(20), {
      commits: [
        commit(day(20), "feat: newest\n\nbody"),
        commit(day(19)),
        commit(day(18), "Merge", { merge: true }),
        commit("2026-10-01T00:00:00Z"),
      ],
    }),
    mine("Teaching", day(10)),
    mine(LOGIN, day(25)),
    mine("stale", "2026-01-01T00:00:00Z"),
  ];
  const { data } = await collect({ repos }, {
    quickAccess: quickAccess({ exclude: [`${LOGIN}/${LOGIN}`] }),
    lately: { count: 3, hideMessages: [`${LOGIN}/teaching`] },
  });

  assert.equal(data.commits30d, 4);
  assert.deepEqual(data.perRepo, [
    { name: "busy", value: 2 }, { name: "Teaching", value: 1 }, { name: LOGIN, value: 1 },
  ]);
  assert.deepEqual(data.lately.map((l) => [l.label, l.message, l.commits30d]), [
    ["busy", "feat: newest", 2], ["Teaching", null, 1], ["stale", "feat: work", 0],
  ]);

  const table = LatelyTable.render(data.lately, links);
  assert.match(table, /<sub>—<\/sub><\/td><td nowrap><sub>2026-12-10</);
  assert.equal(table.split("\n").length, 6);
});

test("makes commit messages inert", () => {
  const hostile = "a | `b` @user #1 <img src=x> [c](http://e.vil) www.e.vil :tada: $x$ **d**\u0007\u202e\nsecond";
  const escaped = escapeUntrusted(hostile, 200);

  assert.doesNotMatch(escaped.replace(/&#\d+;/g, ""), /[|`@#<>[\]():.$*\u0007\u202e]/);
  assert.doesNotMatch(escaped, /second/);
  assert.equal(
    escaped.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))),
    hostile.split("\n")[0].replace(/[\u0007\u202e]/g, ""),
  );
});

test("cuts a commit message to 72 characters", () => {
  assert.equal(escapeUntrusted("x".repeat(100)), `${"x".repeat(71)}…`);
  assert.equal(escapeUntrusted("x".repeat(72)), "x".repeat(72));
});

test("reads counts from the Link header and treats empty repositories as empty", async (t) => {
  const answers = [
    new Response("[{}]", { headers: { link: '<https://api.github.com/x?per_page=1&page=2>; rel="next", <https://api.github.com/x?per_page=1&page=57>; rel="last"' } }),
    new Response("{}", { status: 409 }),
    new Response(null, { status: 204 }),
  ];
  t.mock.method(globalThis, "fetch", async () => answers.shift());
  const client = new GitHubClient({ log: { warn() {} } });

  assert.equal(await client.count("/repos/a/b/commits"), 57);
  assert.deepEqual(await client.get("/repos/a/b/commits"), []);
  assert.deepEqual(await client.get("/repos/a/b/stats/contributors"), []);
});
