/**
 * Turns two APIs into the one plain object every drawing and page reads from.
 *
 * The distinguishing rule, and the reason none of this is a third-party widget:
 * every commit figure is *this user's own*, pulled per author out of
 * /stats/contributors (or the author's commit listing), never the repository
 * totals. Counting a repository's
 * whole history as personal output would be flattering and false — most of these
 * repositories have other authors, and three of them are forks whose history
 * predates any of this work.
 *
 * Only public repositories are read into the result, so a token that can see
 * private ones produces the same page as one that cannot.
 *
 * The return value stays a plain serialisable object on purpose: PROFILE_DUMP
 * writes it to disk and PROFILE_FIXTURE reads it back, so layout work can happen
 * without spending API budget.
 */

const WEEK = 604800; // seconds
const TIMELINE_WEEKS = 52;
const LANGUAGE_RANK_LIMIT = 6;
const REPOSITORY_RANK_LIMIT = 10;
const SEARCH_PAGE_SIZE = 100;
const SEARCH_MAX_PAGES = 10;
const PAGE_SIZE = 100;
const RECENT_WINDOW_DAYS = 30;
const DAY_MS = 86400000;

const PINNED_QUERY = `query($login: String!) {
  user(login: $login) {
    pinnedItems(first: 6, types: REPOSITORY) { nodes { ... on Repository { nameWithOwner } } }
  }
}`;

/** The Sunday 00:00 UTC that opens the week of `date`, in seconds: the key
 *  /stats/contributors buckets by. */
function weekStart(date) {
  const sunday = new Date(date);
  sunday.setUTCHours(0, 0, 0, 0);
  sunday.setUTCDate(sunday.getUTCDate() - sunday.getUTCDay());
  return Math.floor(sunday.getTime() / 1000);
}

/** Midnight UTC opening the first of the `RECENT_WINDOW_DAYS` calendar days
 *  that end with `now`'s. */
function windowStart(now) {
  const today = new Date(now);
  today.setUTCHours(0, 0, 0, 0);
  return new Date(today.getTime() - (RECENT_WINDOW_DAYS - 1) * DAY_MS);
}

/** A repository as named on this profile: qualified with the owner for anything
 *  not in this account, since a row reading "core" says nothing about whose. */
function displayName(repo, login) {
  return repo.owner.login.toLowerCase() === login.toLowerCase() ? repo.name : repo.full_name;
}

export class ProfileCollector {
  #github;
  #npm;
  #log;

  #now;

  constructor({ github, npm, log, now = () => new Date() }) {
    this.#github = github;
    this.#npm = npm;
    this.#log = log;
    this.#now = now;
  }

  async collect(profile) {
    const login = profile.login;
    this.#log.step(`Fetching ${login} …`);

    const since = windowStart(this.#now());
    const launcher = await this.#launcher(profile);
    const candidates = await this.#repositories(profile);
    this.#log.detail(`${candidates.length} public repository candidates discovered`);

    const totals = await this.#walkRepositories(candidates, login, since);
    const repos = totals.repos;
    this.#log.detail(`${repos.length} repositories with attributed commits`);
    const timeline = this.#timeline(totals.weeks);
    const packages = await this.#packages(profile);

    // Merged pull requests, across everything GitHub can see — the one figure
    // here that measures work landing somewhere rather than work happening.
    // Authored would be the flattering number; merged is the one that means
    // something.
    const prsMerged = await this.#mergedPullRequests(login);

    return {
      login,
      repos,
      packages,
      prsMerged,
      recent: this.#recentlyCommitted(totals.activity, profile, launcher.skipped),
      locked: launcher.locked,
      activity: this.#dailyActivity(totals.activity, profile, launcher.excluded, since),
      commits30d: totals.activity.reduce((s, a) => s + a.commits30d, 0),
      downloads30d: packages.reduce((s, p) => s + (p.downloads || 0), 0),
      commitsTotal: totals.mine,
      commits12mo: timeline.reduce((s, w) => s + w.total, 0),
      // Organisations counted by commits landed, not by membership: being in an
      // org says nothing, having written some of its code does.
      orgs: [...totals.owners].filter((o) => o !== login.toLowerCase()).length,
      timeline,
      languages: this.#rank(totals.languages, LANGUAGE_RANK_LIMIT),
      perRepo: this.#rank(new Map(totals.activity
        .filter((a) => a.commits30d > 0)
        .map((a) => [displayName(a.repo, login), a.commits30d])), REPOSITORY_RANK_LIMIT),
    };
  }

  /**
   * Everything the launcher and the activity rows need to know about names listed
   * by hand or pinned on GitHub. Names are lower-cased, and listed ones are
   * resolved through the API so that a renamed repository still matches.
   *
   * `locked` holds the pinned entries, as written, that are not public.
   */
  async #launcher(profile) {
    const q = profile.quickAccess ?? {};
    const locked = [];
    const pinned = new Set();
    for (const { repo: name } of q.pinned ?? []) {
      const repo = await this.#github.get(`/repos/${name}`, { quiet: [404] });
      if (!repo) this.#log.warn(`${name} is not visible to this token — shown with a padlock`);
      if (!repo || repo.private) locked.push(name.toLowerCase());
      pinned.add(name.toLowerCase());
      if (repo) pinned.add(repo.full_name.toLowerCase());
    }

    const excluded = await this.#currentNames(q.exclude);
    const onGitHub = await this.#pinnedOnGitHub(profile.login);

    return { locked, excluded, skipped: new Set([...pinned, ...excluded, ...onGitHub]) };
  }

  async #currentNames(names = []) {
    const all = new Set();
    for (const name of names) {
      all.add(name.toLowerCase());
      const repo = await this.#github.get(`/repos/${name}`, { quiet: [404] });
      if (repo) all.add(repo.full_name.toLowerCase());
    }
    return all;
  }

  /** Zero, which drops the tile, when the search fails. */
  async #mergedPullRequests(login) {
    const query = encodeURIComponent(`type:pr author:${login} is:merged is:public`);
    let reason = "no result";
    try {
      const result = await this.#github.get(`/search/issues?q=${query}&per_page=1`);
      if (result) return result.total_count ?? 0;
    } catch (error) {
      reason = error.message;
    }
    this.#log.warn(`merged pull requests unavailable, the tile is left out: ${reason}`, { annotate: true });
    return 0;
  }

  async #pinnedOnGitHub(login) {
    try {
      const data = await this.#github.graphql(PINNED_QUERY, { login });
      return (data?.user?.pinnedItems?.nodes ?? [])
        .map((n) => n?.nameWithOwner?.toLowerCase())
        .filter(Boolean);
    } catch (error) {
      this.#log.warn(`pinned repositories unavailable: ${error.message}`, { annotate: true });
      return [];
    }
  }

  /**
   * Candidate repositories: those in the latest public commits, the user's own
   * and those of the listed organisations. Commit Search exposes only the latest
   * 1000 commits, so on its own it loses older repositories as activity grows.
   * Which candidates count is decided later, by attributed commits.
   */
  async #repositories(profile) {
    const login = profile.login;
    const repos = new Map();
    const add = (repo) => {
      if (repo && !repo.private) repos.set(repo.full_name.toLowerCase(), repo);
    };

    const listings = [`/users/${login}/repos?type=owner`];
    for (const { url } of profile.nav?.organizations?.path ?? []) {
      listings.push(`/orgs/${new URL(url).pathname.split("/")[1]}/repos?type=public`);
    }
    for (const listing of listings) {
      (await this.#list(listing)).forEach(add);
    }

    for (const fullName of await this.#searchedNames(login)) {
      if (repos.has(fullName.toLowerCase())) continue;
      const repo = await this.#github.get(`/repos/${fullName}`);
      if (repo && !repo.private) add(repo);
      else this.#log.warn(`${fullName} is unreadable or private — dropped from the charts`);
    }

    return [...repos.values()];
  }

  async #searchedNames(login) {
    const query = encodeURIComponent(`author:${login} is:public`);
    const names = new Set();
    let reportedTotal = 0;

    for (let page = 1; page <= SEARCH_MAX_PAGES; page += 1) {
      const result = await this.#github.get(
        `/search/commits?q=${query}&sort=committer-date&order=desc&per_page=${SEARCH_PAGE_SIZE}&page=${page}`
      );
      const items = Array.isArray(result?.items) ? result.items : [];
      reportedTotal = Math.max(reportedTotal, result?.total_count || 0);

      for (const item of items) {
        if (item.repository?.full_name && !item.repository.private) {
          names.add(item.repository.full_name);
        }
      }

      if (items.length < SEARCH_PAGE_SIZE) break;
    }

    if (reportedTotal > SEARCH_PAGE_SIZE * SEARCH_MAX_PAGES) {
      this.#log.detail(
        `${reportedTotal} public commits, Commit Search exposes ${SEARCH_PAGE_SIZE * SEARCH_MAX_PAGES}: older third-party repositories are not discovered`
      );
    }

    return names;
  }

  /** Every page of a listing. An unreadable page stops the run: carrying on
   *  would publish figures with part of the data missing. */
  async #list(path) {
    const items = [];
    for (let page = 1; ; page += 1) {
      const batch = await this.#page(path, page);
      items.push(...batch);
      if (batch.length < PAGE_SIZE) return items;
    }
  }

  async #page(path, page) {
    const url = `${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE_SIZE}&page=${page}`;
    const batch = await this.#github.get(url);
    if (!Array.isArray(batch)) {
      throw new Error(`Could not read ${url}. Refusing to render incomplete figures.`);
    }
    return batch;
  }

  #commitsPath(repo, login) {
    return `/repos/${repo.full_name}/commits?author=${login}`;
  }

  /** The user's commits in a repository, merges excluded. */
  async #ownCommits(repo, login, since) {
    const window = since ? `&since=${since.toISOString()}` : "";
    const commits = await this.#list(`${this.#commitsPath(repo, login)}${window}`);
    return commits.filter((c) => (c.parents?.length ?? 0) < 2);
  }

  /** The user's most recently authored non-merge commit, or null. Reads only as
   *  far as the first page that holds one. */
  async #lastCommit(repo, login) {
    for (let page = 1; ; page += 1) {
      const batch = await this.#page(this.#commitsPath(repo, login), page);
      const own = batch.filter((c) => (c.parents?.length ?? 0) < 2);
      if (own.length) {
        const latest = own.reduce((a, b) =>
          Date.parse(b.commit.author.date) > Date.parse(a.commit.author.date) ? b : a);
        return latest.commit.author.date;
      }
      if (batch.length < PAGE_SIZE) return null;
    }
  }

  /**
   * This user's commit count and weekly buckets, and the repository total.
   * /stats/contributors answers 202 while its cache is cold; when the retries
   * run out the same figures are counted from the commit listings instead.
   */
  async #contributions(repo, login) {
    const stats = await this.#github.get(`/repos/${repo.full_name}/stats/contributors`, { quiet: [202] });

    if (Array.isArray(stats)) {
      const me = stats.find((c) => c.author?.login?.toLowerCase() === login.toLowerCase());
      return {
        mine: me?.total || 0,
        total: stats.reduce((s, c) => s + (c.total || 0), 0),
        weeks: (me?.weeks || []).map((w) => [w.w, w.c]),
      };
    }

    this.#log.detail(`no statistics for ${repo.full_name}, counting its commits`);
    const commits = await this.#ownCommits(repo, login);
    const total = await this.#github.count(`/repos/${repo.full_name}/commits`);
    if (total === null) {
      throw new Error(`Could not count ${repo.full_name}. Refusing to render incomplete figures.`);
    }
    return {
      mine: commits.length,
      total: Math.max(total, commits.length),
      weeks: commits.map((c) => [weekStart(c.commit.author.date), 1]),
    };
  }

  async #walkRepositories(repos, login, since) {
    const languages = new Map();  // language  → bytes attributable to this user
    const weeks = new Map();      // week (ts) → this user's commits
    const owners = new Set();     // accounts this user has actually committed to
    const contributedRepos = [];  // candidates with at least one attributed commit
    const activity = [];          // per contributed repository: last and recent commits
    let mine = 0;

    for (const repo of repos) {
      const lastCommit = await this.#lastCommit(repo, login);
      if (!lastCommit) continue;

      const own = await this.#contributions(repo, login);
      if (own.mine === 0) continue;

      contributedRepos.push(repo);
      mine += own.mine;
      owners.add(repo.owner.login.toLowerCase());
      for (const [week, count] of own.weeks) {
        if (count) weeks.set(week, (weeks.get(week) || 0) + count);
      }

      const days = new Array(RECENT_WINDOW_DAYS).fill(0);
      if (Date.parse(repo.pushed_at) >= since.getTime()) {
        for (const c of await this.#ownCommits(repo, login, since)) {
          const day = Math.floor((Date.parse(c.commit.author.date) - since.getTime()) / DAY_MS);
          if (day >= 0 && day < days.length) days[day] += 1;
        }
      }
      activity.push({ repo, lastCommit, days, commits30d: days.reduce((s, n) => s + n, 0) });

      // Language bytes are scaled by this user's share of the repository's
      // commits. Unweighted, a fork of a mature upstream project would hand him
      // tens of thousands of lines of somebody else's PHP; a 2%-authored
      // repository would outweigh one he wrote alone.
      const share = own.mine / Math.max(own.total, own.mine);
      const bytes = (await this.#github.get(`/repos/${repo.full_name}/languages`)) || {};
      for (const [name, n] of Object.entries(bytes)) {
        languages.set(name, (languages.get(name) || 0) + n * share);
      }

      this.#log.detail(`· ${repo.full_name} — ${own.mine} of ${own.total} commits`);
    }

    return { repos: contributedRepos, languages, weeks, owners, activity, mine };
  }

  /**
   * A dense 52-week series: /stats/contributors only returns weeks with activity
   * for this author, and a line chart drawn from those alone would compress the
   * quiet stretches out of existence and misreport when the work happened.
   *
   * The bucket keys have to land exactly on GitHub's, which are Sunday 00:00
   * UTC. Deriving them arithmetically from the epoch does not work — 1970-01-01
   * was a Thursday, so `floor(now / WEEK) * WEEK` produces Thursday-aligned keys
   * that match nothing and silently yield an all-zero chart.
   */
  #timeline(weeks) {
    const lastWeek = weekStart(this.#now());

    const timeline = Array.from({ length: TIMELINE_WEEKS }, (_, i) => {
      const week = lastWeek - (TIMELINE_WEEKS - 1 - i) * WEEK;
      return { week, total: weeks.get(week) || 0 };
    });

    // Cheap tripwire for the alignment above: activity that exists but lands in
    // no bucket is the signature of an off-by-one-day key, not of a quiet year.
    const seen = [...weeks.values()].reduce((s, n) => s + n, 0);
    const placed = timeline.reduce((s, w) => s + w.total, 0);
    if (seen > 0 && placed === 0) {
      this.#log.warn("no commit week matched the 52-week window — check the Sunday alignment");
    }
    return timeline;
  }

  async #packages(profile) {
    const packages = [];
    for (const project of profile.projects.filter((p) => p.npm)) {
      const version = await this.#npm.version(project.npm);
      if (!version) {
        this.#log.warn(`${project.npm} is not published on npm — no version badge`);
        continue;
      }
      packages.push({
        name: project.npm,
        version,
        downloads: await this.#npm.monthlyDownloads(project.npm),
      });
    }
    return packages;
  }

  /**
   * The self-filling half of the launcher: the repositories holding the user's
   * latest commits, minus anything pinned (here or on GitHub), excluded or
   * archived. Commit dates rather than `pushed_at`, which bots move. Entries
   * with no row to go in are dropped before the list is cut to size.
   */
  #recentlyCommitted(activity, profile, skipped) {
    const q = profile.quickAccess ?? {};
    const rows = new Set((q.rows ?? []).map((r) => r.id));
    const login = profile.login.toLowerCase();

    return this.#latestFirst(activity)
      .filter(({ repo }) => !repo.archived && !skipped.has(repo.full_name.toLowerCase()))
      .map(({ repo }) => ({
        repo: repo.full_name,
        label: displayName(repo, login),
        row: repo.owner.login.toLowerCase() === login ? "personal" : "orgs",
      }))
      .filter((item) => rows.has(item.row))
      .slice(0, q.recentCount ?? 5);
  }

  /** Commits per day across every counted repository, and per day for each of
   *  the latest ones. */
  #dailyActivity(activity, profile, excluded, since) {
    return {
      start: since.toISOString().slice(0, 10),
      total: Array.from({ length: RECENT_WINDOW_DAYS }, (_, day) =>
        activity.reduce((s, a) => s + a.days[day], 0)),
      rows: this.#latestFirst(activity)
        .filter(({ repo }) => !excluded.has(repo.full_name.toLowerCase()))
        .slice(0, profile.lately?.count ?? 8)
        .map(({ repo, lastCommit, days }) => ({
          repo: repo.full_name,
          label: displayName(repo, profile.login),
          days,
          lastCommit,
        })),
    };
  }

  #latestFirst(activity) {
    return [...activity].sort((a, b) => Date.parse(b.lastCommit) - Date.parse(a.lastCommit));
  }

  /** Sort a name→value map descending and fold everything past `limit` into
   *  "Other", so a long tail cannot squeeze the readable rows off the chart. */
  #rank(map, limit) {
    const all = [...map.entries()]
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => b.value - a.value);
    if (all.length <= limit) return all;
    return [
      ...all.slice(0, limit - 1),
      { name: "__other__", value: all.slice(limit - 1).reduce((s, x) => s + x.value, 0) },
    ];
  }
}
