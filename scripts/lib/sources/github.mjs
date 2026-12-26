/**
 * The GitHub REST and GraphQL APIs, with the two failure modes that matter told
 * apart.
 *
 * A missing or unreadable resource is empty and the run continues. Rate limiting
 * is waited out a bounded number of times and is then fatal: swallowing it would
 * let a throttled run replace real figures with zeros and then commit them, which
 * is worse than not running. Search requests made with a token are spaced to stay
 * below GitHub's 30 per minute.
 */
const RATE_LIMIT_ATTEMPTS = 3;
const MAX_WAIT_MS = 90000;
const DEFAULT_WAIT_MS = 60000;
const SEARCH_INTERVAL_MS = 2100;
const SECONDARY_LIMIT = /secondary rate limit|abuse detection/i;

export class GitHubClient {
  #token;
  #log;
  #userAgent;
  #sleep;
  #now;
  #nextSearch = 0;

  constructor({
    token,
    log,
    userAgent = "hector-ae21-profile-generator",
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = Date.now,
  }) {
    this.#token = token;
    this.#log = log;
    this.#userAgent = userAgent;
    this.#sleep = sleep;
    this.#now = now;
  }

  get authenticated() {
    return Boolean(this.#token);
  }

  /**
   * @param quiet statuses the caller handles itself, returned as null without a
   *              warning.
   * @returns the parsed body, or null when the resource is empty for us.
   */
  async get(path, options) {
    return (await this.#request(path, options))?.body ?? null;
  }

  /**
   * The number of items in a paginated listing, read from the `Link` header of a
   * one-item page.
   *
   * @returns the count, or null when the listing is unreadable.
   */
  async count(path) {
    const res = await this.#request(`${path}${path.includes("?") ? "&" : "?"}per_page=1`);
    if (!res) return null;
    const last = res.link?.match(/[?&]page=(\d+)>;\s*rel="last"/);
    if (last) return Number(last[1]);
    return Array.isArray(res.body) ? res.body.length : null;
  }

  /**
   * @returns the `data` of a GraphQL query.
   * @throws when GitHub does not answer it in full.
   */
  async graphql(query, variables = {}) {
    const { res, message } = await this.#send("https://api.github.com/graphql", {
      method: "POST",
      headers: this.#headers(),
      body: JSON.stringify({ query, variables }),
    });
    const body = res.ok ? await res.json() : null;
    if (body?.data && !body.errors) return body.data;
    throw new Error(body?.errors?.[0]?.message ?? `${res.status} ${message}`.trim());
  }

  #headers() {
    const headers = {
      accept: "application/vnd.github+json",
      "user-agent": this.#userAgent,
      "x-github-api-version": "2022-11-28",
    };
    if (this.#token) headers.authorization = `Bearer ${this.#token}`;
    return headers;
  }

  /** @returns `{ body, link }`, or null when the resource is empty for us. An
   *  empty repository (204, or 409 on its commits) is an empty list. */
  async #request(path, { retries202 = 5, quiet = [] } = {}) {
    const url = path.startsWith("http") ? path : `https://api.github.com${path}`;
    const headers = this.#headers();

    for (let attempt = 0; ; attempt++) {
      const { res, message } = await this.#send(url, { headers });

      // Statistics endpoints answer 202 while GitHub warms the cache.
      if (res.status === 202 && attempt < retries202) {
        await this.#sleep(2000 * (attempt + 1));
        continue;
      }

      if (res.status === 204 || res.status === 409) return { body: [], link: null };
      if (res.status === 403) {
        this.#log.warn(`403 on ${path} (not rate limiting): ${message || "no message"} — treating as empty`);
        return null;
      }
      if ([202, 404].includes(res.status)) {
        if (!quiet.includes(res.status)) this.#log.warn(`${res.status} on ${path} — treating as empty`);
        return null;
      }
      if (!res.ok) throw new Error(`${res.status} ${res.statusText} on ${path}`);
      return { body: (await res.json()) ?? null, link: res.headers.get("link") };
    }
  }

  /**
   * One request, repeated while GitHub rate limits it.
   *
   * @returns the response and, for a 403 that is not a rate limit, GitHub's message.
   * @throws when the limit outlasts the attempts.
   */
  async #send(url, init) {
    for (let attempt = 1; ; attempt++) {
      await this.#pace(url);
      const res = await fetch(url, init);
      if (res.status !== 403 && res.status !== 429) return { res, message: "" };

      const message = (await res.json().catch(() => null))?.message ?? "";
      const spent = res.headers.get("x-ratelimit-remaining") === "0";
      const limited = res.status === 429 || spent || res.headers.has("retry-after")
        || SECONDARY_LIMIT.test(message);
      if (!limited) return { res, message };
      if (attempt >= RATE_LIMIT_ATTEMPTS) this.#throwThrottled(res, message);

      const wait = this.#waitFor(res, spent);
      this.#log.detail(`rate limited, retrying in ${Math.ceil(wait / 1000)} s`);
      await this.#sleep(wait);
    }
  }

  async #pace(url) {
    if (!this.#token || !new URL(url).pathname.startsWith("/search/")) return;
    const wait = this.#nextSearch - this.#now();
    if (wait > 0) await this.#sleep(wait);
    this.#nextSearch = this.#now() + SEARCH_INTERVAL_MS;
  }

  /** `retry-after`, else the time to the reset of a spent budget, else a minute. */
  #waitFor(res, spent) {
    const retryAfter = Number(res.headers.get("retry-after") ?? NaN);
    const reset = Number(res.headers.get("x-ratelimit-reset") || 0) * 1000;
    let wait = DEFAULT_WAIT_MS;
    if (Number.isFinite(retryAfter)) wait = retryAfter * 1000;
    else if (spent && reset) wait = reset - this.#now() + 1000;
    return Math.min(Math.max(wait, 1000), MAX_WAIT_MS);
  }

  #throwThrottled(res, message) {
    const reset = Number(res.headers.get("x-ratelimit-reset") || 0) * 1000;
    const mins = reset ? Math.ceil((reset - this.#now()) / 60000) : "?";
    throw new Error(
      `GitHub API rate limit exhausted (resets in ~${mins} min): ${message || res.status}\n` +
      (this.#token ? "" : "No GITHUB_TOKEN set — unauthenticated runs get only 60 requests/hour.\n") +
      "Refusing to render: a throttled run would replace real figures with zeros."
    );
  }
}
