import { UpstreamHttpError } from '@/adapters/http/adminApi/misc/upstreamJson';
import { CORE_PACKAGE, isCoreVersion } from '@/shared/coreVersions';
import { channelOfVersion } from '@/shared/serverVersion';

/**
 * "What is the newest version out there" for the parts an installation can update:
 * the server core and the two web bundles (GitHub releases), plus the addon packages
 * (npm). Null means "we do not know right now", never "there is no such version" —
 * the admin UI renders it as `unknown` rather than as up-to-date.
 */
export type UpdateCheckLatest = {
  core: string | null;
  corePrerelease: string | null;
  ui: string | null;
  sonnUi: string | null;
  /**
   * Newest *prerelease* of each web bundle, for an install on the beta channel.
   *
   * Alongside `ui`/`sonnUi` rather than replacing them, for the same reason `core` and
   * `corePrerelease` sit side by side: the Admin UI reading this payload may be older
   * than the server writing it, so the stable fields have to keep meaning what they did.
   */
  uiPrerelease: string | null;
  sonnUiPrerelease: string | null;
  /**
   * The `minCore` each of those releases states, so the console can tell the user a bundle
   * is out of reach *before* they press the button and collect a 409.
   *
   * Read from a `version.json` published beside the tarball. Null both when a release
   * states no minimum and when it predates minimums entirely — the same answer, and the
   * same consequence: nothing here blocks it, and the server's preflight is the backstop.
   */
  uiMinCore: string | null;
  uiPrereleaseMinCore: string | null;
  sonnUiMinCore: string | null;
  sonnUiPrereleaseMinCore: string | null;
  /** Newest published build of the client the speakers run. */
  sonnClient: string | null;
  components: Record<string, string>;
  componentDescriptions: Record<string, string>;
  /**
   * The version the in-app update would install if asked now, and the channel that makes it
   * so. Decided here and not in the console, because it is the server that will act on it:
   * `core` and `corePrerelease` say what was released, this says what this installation is
   * offered, which on a dev build is neither.
   */
  coreOffered: string | null;
  coreChannel: string | null;
};

export type UpdateCheckResult = { latest: UpdateCheckLatest; checkedAt: string };

export type GithubPart = {
  core: string | null;
  corePrerelease: string | null;
  ui: string | null;
  sonnUi: string | null;
  uiPrerelease: string | null;
  sonnUiPrerelease: string | null;
  uiMinCore: string | null;
  uiPrereleaseMinCore: string | null;
  sonnUiMinCore: string | null;
  sonnUiPrereleaseMinCore: string | null;
  sonnClient: string | null;
};
export type NpmPart = {
  components: Record<string, string>;
  componentDescriptions: Record<string, string>;
  coreOffered: string | null;
  coreChannel: string | null;
};

const EMPTY_GITHUB: GithubPart = {
  core: null,
  corePrerelease: null,
  ui: null,
  sonnUi: null,
  uiPrerelease: null,
  sonnUiPrerelease: null,
  uiMinCore: null,
  uiPrereleaseMinCore: null,
  sonnUiMinCore: null,
  sonnUiPrereleaseMinCore: null,
  sonnClient: null,
};
const EMPTY_NPM: NpmPart = { components: {}, componentDescriptions: {}, coreOffered: null, coreChannel: null };

/** How many releases back the notes go: further behind than that, GitHub has the rest. */
const NOTES_LISTED = 30;

/** Whether what changed between two core versions is asked of the commits: one of them is a dev build. */
export function comparesCommits(from: string | null, to: string | null): boolean {
  return Boolean(from && to && isCoreVersion(from) && isCoreVersion(to) && [from, to].some((version) => channelOfVersion(version) === 'dev'));
}

/** How many comparisons of two core versions are kept. */
const CHANGES_KEPT = 8;

/**
 * What a listener would notice, from the commits: what is new and what was fixed, without the kind
 * and the place in the code that lead the subject. Newest first, as the releases are.
 */
export function notesFromCommits(messages: string[]): string {
  const of = (kinds: string[]): string[] =>
    messages
      .flatMap((message) => {
        const found = /^(\w+)(?:\([^)]*\))?!?:\s*(.+)$/.exec(message.split('\n')[0] ?? '');
        const words = found?.[2]?.trim() ?? '';
        return found && words && kinds.includes(found[1] ?? '') ? [`- ${words.charAt(0).toUpperCase()}${words.slice(1)}`] : [];
      })
      .reverse();
  const made = of(['feat']);
  const mended = of(['fix', 'perf']);
  return [
    ...(made.length ? ['**New**', '', ...made, ''] : []),
    ...(mended.length ? ['**Fixed**', '', ...mended, ''] : []),
  ]
    .join('\n')
    .trim();
}

/** How long to leave an upstream alone after it refused, when it did not say itself. */
const DEFAULT_BACKOFF_MS = 60_000;
/** A stated reset far in the future is more likely a clock skew than a real wait. */
const MAX_BACKOFF_MS = 60 * 60 * 1000;

export type UpdateCheckerDeps = {
  fetchJson: (url: string) => Promise<unknown>;
  /** Declared addon packages to look up on npm, as name → range. */
  declaredPackages: () => Record<string, string>;
  /** What the in-app core update would install now; see `UpdateCheckLatest.coreOffered`. */
  coreOffer?: () => Promise<{ version: string | null; channel: string }>;
  now?: () => number;
  githubTtlMs?: number;
  npmTtlMs?: number;
  coreRepo?: string;
  uiRepo?: string;
  sonnUiRepo?: string;
  sonnClientRepo?: string;
};

/** The parts that are released with notes, beside the components, which are named `component:<package>`. */
export const NOTED_PARTS = ['core', 'sonnUi', 'speakers'] as const;
export type NotedPart = (typeof NOTED_PARTS)[number] | `component:${string}`;

/** Our own packages, each released from the repository of its name. */
const COMPONENT = /^component:@(sonn-audio\/[a-z0-9-]+)$/;

/** One release and what was written with it, as GitHub's markdown. */
export type ReleaseNotes = { version: string; prerelease: boolean; publishedAt: string | null; url: string | null; notes: string };

export type UpdateChecker = {
  check(force: boolean): Promise<UpdateCheckResult>;
  /** The part a request names, or null when this server has none of that name. */
  notedPart(name: string | null): NotedPart | null;
  /** The releases of a part, newest first. Rejects when they cannot be read and never were. */
  notes(part: NotedPart): Promise<ReleaseNotes[]>;
  /** What changed in the core from one published version to another, for a dev build, which nobody writes notes for. */
  coreChanges(from: string, to: string): Promise<ReleaseNotes>;
};

function stripV(tag: string | null | undefined): string | null {
  const trimmed = (tag ?? '').trim().replace(/^v/i, '');
  return trimmed || null;
}

/**
 * How long to stay off an upstream that just refused us.
 *
 * Prefers the reset the upstream stated, so the budget comes back exactly when GitHub
 * says it does instead of on a guess.
 */
export function backoffMsFor(err: unknown, now: number): number {
  const stated = err instanceof UpstreamHttpError ? err.rateLimitResetAtMs : null;
  if (stated === null) return DEFAULT_BACKOFF_MS;
  const wait = stated - now;
  if (wait <= 0) return DEFAULT_BACKOFF_MS;
  return Math.min(wait, MAX_BACKOFF_MS);
}

/** A refusal cannot be answered by asking a sibling endpoint on the same host. */
function isRefusal(err: unknown): boolean {
  return err instanceof UpstreamHttpError && err.isRefusal;
}

/**
 * One cached upstream half: fresh values are reused, a refusal keeps whatever was
 * known before, and nothing that came out of a failure is ever stored as an answer.
 *
 * That last rule is the one that matters. The lookups below turn every failure into
 * `null`, so caching the result of a failed refresh would pin "unknown" for a whole
 * TTL — and overwrite good values that were already there, which reads to the user as
 * a server that suddenly knows less than it did a minute ago.
 */
class CachedPart<T> {
  private cache: { data: T; at: number } | null = null;
  private inFlight: Promise<T> | null = null;
  private backoffUntil = 0;

  public constructor(
    private readonly load: () => Promise<T>,
    private readonly ttlMs: number,
    private readonly now: () => number,
  ) {}

  /**
   * `force` skips the TTL — it is what the admin UI's refresh button sends — but it
   * does not skip a backoff. A user pressing refresh against a spent quota would
   * otherwise keep it spent.
   */
  public async get(force: boolean): Promise<T> {
    const now = this.now();
    if (!force && this.cache && now - this.cache.at < this.ttlMs) {
      return this.cache.data;
    }
    if (now < this.backoffUntil) {
      if (this.cache) return this.cache.data;
      throw new Error('upstream unavailable and nothing cached yet');
    }
    if (!this.inFlight) {
      this.inFlight = this.load()
        .then((data) => {
          this.cache = { data, at: this.now() };
          return data;
        })
        .catch((err: unknown) => {
          this.backoffUntil = this.now() + backoffMsFor(err, this.now());
          if (this.cache) return this.cache.data;
          throw err;
        })
        .finally(() => {
          this.inFlight = null;
        });
    }
    return this.inFlight;
  }
}

export function createUpdateChecker(deps: UpdateCheckerDeps): UpdateChecker {
  const now = deps.now ?? (() => Date.now());
  const coreRepo = deps.coreRepo ?? 'sonn-audio/core';
  const uiRepo = deps.uiRepo ?? 'sonn-audio/adminui';
  const sonnUiRepo = deps.sonnUiRepo ?? 'sonn-audio/sonnui';
  const sonnClientRepo = deps.sonnClientRepo ?? 'sonn-audio/sonn-client';

  /**
   * Newest release tag for a repo, tried three ways: a repo with no non-prerelease
   * release 404s on `releases/latest`, and one with no releases at all still has tags.
   * A refusal stops the walk — the other two URLs would refuse too, and each costs a
   * request from the same small budget.
   */
  async function fetchRepoLatestTag(repo: string): Promise<string | null> {
    const base = `https://api.github.com/repos/${repo}`;
    const attempts: Array<{ url: string; pick: (data: unknown) => string | null }> = [
      { url: `${base}/releases/latest`, pick: (d) => (d as { tag_name?: string })?.tag_name ?? null },
      {
        url: `${base}/releases?per_page=1`,
        pick: (d) => (Array.isArray(d) ? ((d[0] as { tag_name?: string })?.tag_name ?? null) : null),
      },
      {
        url: `${base}/tags?per_page=1`,
        pick: (d) => (Array.isArray(d) ? ((d[0] as { name?: string })?.name ?? null) : null),
      },
    ];
    for (const attempt of attempts) {
      try {
        const found = attempt.pick(await deps.fetchJson(attempt.url));
        if (found) return found;
      } catch (err) {
        if (isRefusal(err)) throw err;
        // Answered, but not with what we asked for: the next endpoint may still know.
      }
    }
    return null;
  }

  /**
   * Both answers for one repo — newest release and newest prerelease — from one listing.
   *
   * Asking twice would be the obvious shape and is the wrong one. The listing already
   * contains both, and this check now wants both for three repos rather than one, so a
   * lookup each would double what a refreshed check costs from a budget of sixty an hour.
   * Falling back to the walk only when no ordinary release appears in the window keeps the
   * common case at a single request per repo.
   *
   * A refusal propagates, which is what leaves the cache holding what it already knew. A
   * 404 does not: a repo with no releases has *answered*, and turning that into a rejection
   * would take the other repos' tags down with it — they share one `Promise.all`.
   *
   * With `assetName`, a release counts only once that file hangs on it. A bundle release is
   * published first and its files are attached by a workflow some seconds later; in between
   * the tag exists and nothing about it can be read. A check that landed there reported the
   * new version with no minimum, and the console offered a bundle the server then refused.
   */
  async function fetchRepoLatest(
    repo: string,
    assetName?: string,
  ): Promise<{ tag: string | null; prerelease: string | null }> {
    let data: unknown = null;
    try {
      data = await deps.fetchJson(`https://api.github.com/repos/${repo}/releases?per_page=20`);
    } catch (err) {
      if (isRefusal(err)) throw err;
    }
    type Entry = { tag_name?: string; prerelease?: boolean; assets?: Array<{ name?: string }> };
    const entries = (Array.isArray(data) ? data : []).filter(
      (r): r is Entry => !!r && typeof r === 'object' && !(r as { draft?: boolean }).draft,
    );
    // A listing that does not say what hangs on a release is taken at its word.
    const complete = (r: Entry): boolean =>
      !assetName || !Array.isArray(r.assets) || r.assets.some((asset) => asset?.name === assetName);
    const pick = (wantPrerelease: boolean): string | null =>
      entries.find((r) => (r.prerelease === true) === wantPrerelease && complete(r))?.tag_name ?? null;

    const prerelease = pick(true);
    const tag = pick(false);
    if (tag || entries.some((r) => r.prerelease !== true)) {
      // Found, or there is an ordinary release that is not complete yet: the walk below would
      // only hand back the very tag that was just passed over.
      return { tag, prerelease };
    }
    // No ordinary release inside the window — a repo that only ships prereleases, or one
    // whose last stable is more than twenty releases back. The walk still finds it.
    return { tag: await fetchRepoLatestTag(repo), prerelease };
  }

  /**
   * The minimum core a published bundle release states, from the `version.json` uploaded
   * beside its tarball.
   *
   * Swallows every failure, unlike the tag lookups above, and the difference is on purpose.
   * This is enrichment: without it the console simply cannot grey a button out early, and
   * the server's preflight refuses the install anyway. Letting a missing manifest — which
   * every release from before this feature has — reject would take the whole batch of
   * versions down with it for the sake of a nicety.
   *
   * These come off `github.com/<repo>/releases/download/...`, not the API host, so they
   * cost nothing from the hourly request budget the rest of this file is careful with.
   */
  async function fetchReleaseMinCore(repo: string, tag: string | null): Promise<string | null> {
    if (!tag) return null;
    try {
      const data = await deps.fetchJson(
        `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/version.json`,
      );
      const minCore = (data as { minCore?: unknown } | null)?.minCore;
      return typeof minCore === 'string' && minCore.trim() ? minCore.trim() : null;
    } catch {
      return null;
    }
  }

  /** Release tags for core and the two web bundles. Rejects when the API refused, so the caller
   *  keeps what it knew instead of storing four nulls as an answer. */
  async function fetchGithubPart(): Promise<GithubPart> {
    const [core, ui, sonnUi, sonnClientTag] = await Promise.all([
      fetchRepoLatest(coreRepo),
      fetchRepoLatest(uiRepo, 'admin-dist.tgz'),
      fetchRepoLatest(sonnUiRepo, 'sonnui-dist.tgz'),
      // The speaker client has no prerelease channel of its own, so one lookup is enough.
      fetchRepoLatestTag(sonnClientRepo),
    ]);
    const [uiMin, uiPreMin, sonnUiMin, sonnUiPreMin] = await Promise.all([
      fetchReleaseMinCore(uiRepo, ui.tag),
      fetchReleaseMinCore(uiRepo, ui.prerelease),
      fetchReleaseMinCore(sonnUiRepo, sonnUi.tag),
      fetchReleaseMinCore(sonnUiRepo, sonnUi.prerelease),
    ]);
    return {
      core: stripV(core.tag),
      corePrerelease: stripV(core.prerelease),
      ui: stripV(ui.tag),
      sonnUi: stripV(sonnUi.tag),
      uiPrerelease: stripV(ui.prerelease),
      sonnUiPrerelease: stripV(sonnUi.prerelease),
      uiMinCore: uiMin,
      uiPrereleaseMinCore: uiPreMin,
      sonnUiMinCore: sonnUiMin,
      sonnUiPrereleaseMinCore: sonnUiPreMin,
      sonnClient: stripV(sonnClientTag),
    };
  }

  async function fetchNpmLatest(
    name: string,
  ): Promise<{ version: string | null; description: string | null }> {
    const data = (await deps.fetchJson(`https://registry.npmjs.org/${name}`)) as {
      'dist-tags'?: { latest?: string };
      description?: string;
    };
    return { version: data['dist-tags']?.latest ?? null, description: data.description ?? null };
  }

  /** Latest npm versions for the declared component packages. Rejects when every
   *  lookup failed, which is a registry problem rather than an empty answer. */
  async function fetchNpmPart(): Promise<NpmPart> {
    const names = Object.keys(deps.declaredPackages());
    const components: Record<string, string> = {};
    const componentDescriptions: Record<string, string> = {};
    let failures = 0;
    // Beside the components and not counted with them: it is one more registry lookup, and
    // not knowing it must not cost the component versions that did arrive.
    const coreOffer = deps.coreOffer
      ? deps.coreOffer().catch(() => null)
      : Promise.resolve(null);
    await Promise.all(
      names.map(async (name) => {
        try {
          const { version, description } = await fetchNpmLatest(name);
          if (version) components[name] = version;
          if (description) componentDescriptions[name] = description;
        } catch {
          failures += 1;
        }
      }),
    );
    if (names.length > 0 && failures === names.length) {
      throw new Error('every npm lookup failed');
    }
    const offer = await coreOffer;
    return {
      components,
      componentDescriptions,
      coreOffered: offer?.version ?? null,
      coreChannel: offer?.channel ?? null,
    };
  }

  const github = new CachedPart(
    fetchGithubPart,
    deps.githubTtlMs ?? 15 * 60 * 1000,
    now,
  );
  /** A listing of its own, asked only when somebody reads the notes: the check runs all day and needs none of this. */
  async function fetchNotes(repo: string): Promise<ReleaseNotes[]> {
    const data = await deps.fetchJson(`https://api.github.com/repos/${repo}/releases?per_page=${NOTES_LISTED}`);
    type Entry = { tag_name?: string; prerelease?: boolean; draft?: boolean; published_at?: string; html_url?: string; body?: string | null };
    return (Array.isArray(data) ? (data as Array<Entry | null>) : []).flatMap((entry) => {
      const version = stripV(entry?.tag_name);
      if (!entry || !version || entry.draft) return [];
      return [
        {
          version,
          prerelease: entry.prerelease === true,
          publishedAt: entry.published_at ?? null,
          url: entry.html_url ?? null,
          notes: entry.body ?? '',
        },
      ];
    });
  }
  const notesOf = (repo: string): CachedPart<ReleaseNotes[]> =>
    new CachedPart(() => fetchNotes(repo), deps.githubTtlMs ?? 15 * 60 * 1000, now);
  const notes = new Map<NotedPart, CachedPart<ReleaseNotes[]>>([
    ['core', notesOf(coreRepo)],
    ['sonnUi', notesOf(sonnUiRepo)],
    ['speakers', notesOf(sonnClientRepo)],
  ]);
  /** Only a package this server declares: a name from outside must not choose what is fetched. */
  function notedPart(name: string | null): NotedPart | null {
    const known = NOTED_PARTS.find((part) => part === name);
    if (known) return known;
    if (!name || !COMPONENT.test(name)) return null;
    return Object.hasOwn(deps.declaredPackages(), name.slice('component:'.length)) ? (name as NotedPart) : null;
  }
  function releasesOf(part: NotedPart): Promise<ReleaseNotes[]> {
    let releases = notes.get(part);
    if (!releases) {
      const repo = COMPONENT.exec(part)?.[1];
      if (!repo) return Promise.reject(new Error(`no releases known for ${part}`));
      releases = notesOf(repo);
      notes.set(part, releases);
    }
    return releases.get(false);
  }
  /** The commit a published core was built from, which npm keeps with it. */
  async function coreCommit(version: string): Promise<string> {
    const data = (await deps.fetchJson(`https://registry.npmjs.org/${CORE_PACKAGE.replace('/', '%2F')}/${encodeURIComponent(version)}`)) as { gitHead?: string };
    if (!data?.gitHead) throw new Error(`no commit known for ${version}`);
    return data.gitHead;
  }

  async function fetchCoreChanges(from: string, to: string): Promise<ReleaseNotes> {
    const [base, head] = await Promise.all([coreCommit(from), coreCommit(to)]);
    const data = (await deps.fetchJson(`https://api.github.com/repos/${coreRepo}/compare/${base}...${head}`)) as {
      html_url?: string;
      commits?: Array<{ commit?: { message?: string } }>;
    };
    return {
      version: to,
      prerelease: true,
      publishedAt: null,
      url: data?.html_url ?? null,
      notes: notesFromCommits((data?.commits ?? []).map((entry) => entry.commit?.message ?? '')),
    };
  }

  /** Two published versions never differ otherwise than they did, so an answer is kept; only the last few are asked for. */
  const changes = new Map<string, CachedPart<ReleaseNotes>>();
  function coreChanges(from: string, to: string): Promise<ReleaseNotes> {
    const key = `${from}...${to}`;
    let part = changes.get(key);
    if (!part) {
      part = new CachedPart(() => fetchCoreChanges(from, to), Number.POSITIVE_INFINITY, now);
      changes.set(key, part);
      if (changes.size > CHANGES_KEPT) changes.delete(changes.keys().next().value as string);
    }
    return part.get(false);
  }
  const npm = new CachedPart(fetchNpmPart, deps.npmTtlMs ?? 60 * 1000, now);

  return {
    notedPart,
    notes: releasesOf,
    coreChanges,
    /**
     * The two halves fail independently: a spent GitHub budget must not also hide the
     * component versions, which come from npm and have no such limit. An unavailable
     * half reports nulls for this response only — the cache keeps whatever it knew.
     */
    async check(force: boolean): Promise<UpdateCheckResult> {
      const [githubPart, npmPart] = await Promise.all([
        github.get(force).catch(() => EMPTY_GITHUB),
        npm.get(force).catch(() => EMPTY_NPM),
      ]);
      // Spread rather than restated field by field: the two halves together *are* the
      // payload, and listing them here only created a third place to forget one.
      return {
        latest: { ...githubPart, ...npmPart },
        checkedAt: new Date(now()).toISOString(),
      };
    },
  };
}
