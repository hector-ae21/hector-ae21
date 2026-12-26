import assert from "node:assert/strict";
import test from "node:test";

import { HeaderTable } from "../scripts/lib/pages/header.mjs";
import { level, quartiles, RecentChart } from "../scripts/lib/drawings/recent-chart.mjs";
import { ReadmePage } from "../scripts/lib/pages/readme.mjs";
import { ProfileCollector } from "../scripts/lib/sources/collector.mjs";
import { GitHubClient } from "../scripts/lib/sources/github.mjs";
import { Theme } from "../scripts/lib/theme.mjs";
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

test("counts 30 UTC calendar days, dense, and lists the latest repositories", async () => {
  const repos = [
    mine("busy", day(20), {
      commits: [
        commit(day(26)),
        commit(day(20)),
        commit(day(20)),
        commit(day(18), "Merge", { merge: true }),
        commit("2026-11-27T00:00:00Z"),
        commit("2026-11-26T23:59:59Z"),
      ],
    }),
    mine("older", day(10)),
    mine(LOGIN, day(25)),
    mine("stale", "2026-01-01T00:00:00Z"),
    mine("hidden", day(26), { private: true }),
  ];
  const { data } = await collect({ repos }, {
    quickAccess: quickAccess({ exclude: [`${LOGIN}/${LOGIN}`] }),
    lately: { count: 3 },
  });
  const { start, total, rows } = data.activity;
  const sum = (days) => days.reduce((s, n) => s + n, 0);

  assert.equal(start, "2026-11-27");
  assert.equal(total.length, 30);
  assert.deepEqual([total[0], total[13], total[23], total[24], total[28], total[29]], [1, 1, 2, 0, 1, 1]);
  assert.equal(sum(total), data.commits30d);
  assert.equal(data.commits30d, 6);
  assert.deepEqual(rows.map((r) => [r.label, r.days.length, sum(r.days)]),
    [["busy", 30, 4], ["older", 30, 1], ["stale", 30, 0]]);
  assert.equal(sum(data.perRepo.map((r) => r.value)), data.commits30d);
});

test("steps cells by the quartiles of the non-zero days", () => {
  const limits = quartiles([0, 8, 1, 2, 0, 3, 4, 5, 6, 7]);
  assert.deepEqual(limits, [2, 4, 6]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 8].map((v) => level(v, limits)), [0, 1, 1, 2, 2, 3, 3, 4, 4]);
  assert.equal(level(1, quartiles([1])), 1);
  assert.deepEqual([1, 9].map((v) => level(v, quartiles([1, 1, 1, 1, 9]))), [1, 4]);
});

const activity = (commitsOnLastDay) => {
  const days = Array.from({ length: 30 }, (_, i) => (i === 29 ? commitsOnLastDay : 0));
  return { start: "2026-11-27", total: days, rows: [{ label: "only", days, lastCommit: day(26) }] };
};

test("draws one repository holding one commit, and says so when there is none", () => {
  const svg = new RecentChart(new Theme("light"), activity(1), "Title").render();

  assert.equal(svg.match(/class="column"/g).length, 1);
  assert.equal(svg.match(/fill-opacity="0\.45"/g).length, 2, "the cell and its legend step");
  assert.match(svg, />1<\/text>/);
  assert.match(svg, />27 Nov<\/text>/);
  assert.match(svg, />26 Dec<\/text>/);
  assert.match(new RecentChart(new Theme("dark"), activity(0), "Title").render(), />No data yet</);
});

test("puts the day-by-day chart between the bars and the year, and no table", () => {
  const empty = { nav: { sections: [] }, quickAccess: {}, login: LOGIN };
  const readme = new ReadmePage({
    profile: {
      ...empty,
      about: { heading: "About", points: [] },
      stack: { heading: "Stack", groups: [] },
      copy: { metrics: { heading: "Code", note: "" }, footer: "" },
      user: {},
    },
    data: { recent: [], activity: activity(1) },
    links: {
      picture: (base, alt) => `[${base}:${alt}]`,
      chartGrid: () => "[bars]",
      inlinePicture: () => "",
    },
    log: { warn() {} },
    stamp: "2026-12-26",
  }).render();

  assert.match(readme, /\[bars\]\s+\[recent:My commits per day[^\]]+1 latest[^\]]+\]\s+\[activity:/);
  assert.doesNotMatch(readme, /Lately|<th/);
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
