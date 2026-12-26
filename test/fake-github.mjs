/** A GitHub client answering from a declarative description of repositories. */

export const LOGIN = "hector-ae21";
export const NOW = new Date("2026-12-26T12:00:00Z");

export function commit(date, message = "feat: work", { merge = false } = {}) {
  return {
    parents: merge ? [{}, {}] : [{}],
    html_url: `https://github.com/example/commit/${Date.parse(date)}`,
    commit: { message, author: { date } },
  };
}

export function repository(fullName, { commits = [], ...extra } = {}) {
  const [owner, name] = fullName.split("/");
  return {
    name,
    full_name: fullName,
    owner: { login: owner },
    private: false,
    fork: false,
    archived: false,
    pushed_at: commits[0]?.commit.author.date ?? "2020-01-01T00:00:00Z",
    commits,
    ...extra,
  };
}

/**
 * @param repos     everything that exists; `renamedFrom` answers the old name too
 * @param search    full names Commit Search returns
 * @param stats     full name to a /stats/contributors answer; null means 202
 * @param pinnedOn  full names pinned on GitHub, or an Error to fail with
 */
export function fakeGitHub({ repos = [], search = [], stats = {}, pinnedOn = [], totals = {} }) {
  const calls = [];
  const find = (name) => repos.find((r) =>
    [r.full_name, r.renamedFrom].some((n) => n?.toLowerCase() === name.toLowerCase()));
  const paged = (items, url) => {
    const page = Number(url.searchParams.get("page") ?? 1);
    const size = Number(url.searchParams.get("per_page") ?? 30);
    return items.slice((page - 1) * size, page * size);
  };

  return {
    calls,
    async get(path) {
      calls.push(path);
      const url = new URL(path, "https://api.github.com");
      const [, root, a, b, c, d] = url.pathname.split("/");

      if (root === "search" && a === "commits") {
        return { total_count: search.length, items: search.map((name) => ({ repository: find(name) })) };
      }
      if (root === "search") return { total_count: 0 };
      if (root === "users") {
        return paged(repos.filter((r) => !r.private && r.owner.login === a), url);
      }
      if (root === "orgs") {
        return paged(repos.filter((r) => !r.private && r.owner.login === a), url);
      }

      const repo = find(`${a}/${b}`);
      if (!repo) return null;
      if (!c) return repo;
      if (c === "languages") return { TypeScript: 100 };
      if (c === "stats" && d === "contributors") {
        if (repo.full_name in stats) return stats[repo.full_name];
        const mine = repo.commits.filter((x) => x.parents.length < 2).length;
        return mine ? [{ author: { login: LOGIN }, total: mine, weeks: [] }] : [];
      }
      if (c === "commits") {
        const since = Date.parse(url.searchParams.get("since") ?? 0);
        return paged(repo.commits.filter((x) => Date.parse(x.commit.author.date) >= since), url);
      }
      throw new Error(`Unexpected GitHub request: ${path}`);
    },
    async count(path) {
      calls.push(`count ${path}`);
      const [, , owner, name] = path.split("/");
      return totals[`${owner}/${name}`] ?? null;
    },
    async graphql() {
      if (pinnedOn instanceof Error) throw pinnedOn;
      return { user: { pinnedItems: { nodes: pinnedOn.map((nameWithOwner) => ({ nameWithOwner })) } } };
    },
  };
}
