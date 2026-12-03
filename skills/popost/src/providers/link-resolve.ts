/**
 * Share links the CLI resolves on the user's own machine before a link is submitted to the platform.
 *
 * A share link carries no post id: it only redirects to the post. Some sites refuse the platform's servers that
 * redirect while a request from the user's machine gets it, so the CLI follows the redirects here and submits the post
 * link it ends at. Nothing is charged for this and nothing but the link itself is requested: https only, only hosts of
 * the same site, at most MAX_HOPS redirects of HOP_TIMEOUT_MS each, no cookies, response bodies discarded. When the
 * walk fails for any reason the original link is submitted unchanged and the platform's own answer applies.
 */
import type { Runtime } from '../runtime';

export const MAX_HOPS = 5;
export const HOP_TIMEOUT_MS = 10_000;
/** Reddit answers 403 to a request without a User-Agent. */
const USER_AGENT = 'Mozilla/5.0 (compatible; link-preview)';

interface LocalShareRule {
  /** The site's domain: the link and every redirect must be on it or a sub-domain of it. */
  readonly domain: string;
  readonly isShareLink: (url: URL) => boolean;
  /** The post link to submit when `url` is a post page, else null (keep following). */
  readonly postLink: (url: URL) => string | null;
}

const REDDIT_SHARE = /^\/(?:r|u|user)\/[A-Za-z0-9_-]{1,32}\/s\/[A-Za-z0-9]{4,32}\/?$/i;
const REDDIT_POST = /^\/(?:(?:r|u|user)\/[A-Za-z0-9_-]{1,32}\/)?comments\/[A-Za-z0-9]{1,12}(?:\/[^/]*)?/i;

/** One entry per site whose share links are resolved locally. */
const LOCAL_SHARE_RULES: readonly LocalShareRule[] = [
  {
    domain: 'reddit.com',
    isShareLink: (url) => REDDIT_SHARE.test(url.pathname),
    // /r/<sub>/comments/<id>/<title>/ without the tracking query the redirect adds
    postLink: (url) => {
      const path = REDDIT_POST.exec(url.pathname)?.[0];
      return path ? `https://${url.hostname}${path.replace(/\/$/, '')}/` : null;
    },
  },
];

const onDomain = (url: URL, domain: string): boolean => {
  const host = url.hostname.toLowerCase();
  return url.protocol === 'https:' && (host === domain || host.endsWith(`.${domain}`));
};

const parse = (raw: string, base?: URL): URL | null => {
  try {
    return new URL(raw, base);
  } catch {
    return null;
  }
};

const ruleFor = (url: URL): LocalShareRule | undefined => LOCAL_SHARE_RULES.find((rule) => onDomain(url, rule.domain) && rule.isShareLink(url));

/** Where the hop redirects to, or null (not a redirect, refused, network error, timeout). */
const nextHop = async (rt: Runtime, current: URL): Promise<URL | null> => {
  try {
    const response = await rt.fetch(current.href, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' },
      signal: AbortSignal.timeout(HOP_TIMEOUT_MS),
    });
    void response.body?.cancel().catch(() => undefined);
    const location = response.headers.get('location');
    return response.status >= 300 && response.status < 400 && location ? parse(location, current) : null;
  } catch {
    return null;
  }
};

/**
 * The post link a share link leads to, or null when `link` is not a share link resolved locally or the walk did not
 * reach a post (refused, failed, left the site, too many redirects).
 */
export const resolveShareLink = async (rt: Runtime, link: string): Promise<string | null> => {
  const start = parse(link.replace(/^http:\/\//i, 'https://'));
  const rule = start && ruleFor(start);
  if (!start || !rule) return null;
  let current: URL | null = start;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    current = await nextHop(rt, current);
    if (!current || !onDomain(current, rule.domain)) return null;
    const post = rule.postLink(current);
    if (post) return post;
  }
  return null;
};
