/**
 * Share links resolved on the user's machine (providers/link-resolve.ts): `link parse` / `inspiration add` follow a
 * Reddit share link's redirects with the runtime's fetch and submit the post link it leads to. The site is a fake
 * fetch; the platform is the in-memory fake of the open API.
 */
import { describe, expect, it } from 'vitest';
import type { FetchHandler } from '../src/testing/memory';
import { cli, err, newScene, ok, BASE_URL } from './image-helpers';

const SHARE = 'https://www.reddit.com/r/aww/s/8f7eKqYppb';
const POST = 'https://www.reddit.com/r/aww/comments/1yaynge/a_title/';
const TASK = '5f0c9a1e-3b7d-4c52-9a41-2d6e8f7b1c03';
const CONFIRM = ['--confirm', '--max-credits', '9'];

type Site = (request: Request) => Response;
const redirect = (location: string): Response => new Response(null, { status: 301, headers: { location } });

/** The platform fake plus `site` for every request that is not the platform's; records the site's requests. */
const scene = async (site: Site) => {
  const hops: Request[] = [];
  const s = await newScene({
    env: { POPOST_PROVIDER_CONFIG: '/work/no-config.json' },
    fetchHandler:
      (stub): FetchHandler =>
      (request) => {
        if (request.url.startsWith(BASE_URL)) return stub.fetch(request);
        hops.push(request);
        return site(request);
      },
  });
  const failed = { id: TASK, status: 'failed', created: true, chargedCredits: 0, createdAt: '2026-12-03T00:00:00Z', updatedAt: '2026-12-03T00:00:01Z', error: { code: 'LINK_UNSUPPORTED', message: 'open it in your browser and paste the full address' } };
  s.stub.set('POST', '/links/parse', () => ok({ task: { ...failed, status: 'pending', error: undefined } }));
  s.stub.set('GET', '/links/parse', (req) => (req.query.id === TASK ? ok({ task: failed }) : err(404, 'LINK_IMPORT_NOT_FOUND', 'unknown')));
  const rt = { ...s.rt, sleep: async () => undefined };
  const submittedUrls = (): unknown[] => s.stub.calls('POST', '/links/parse').map((call) => call.json?.url);
  return { ...s, rt, hops, submittedUrls };
};

describe('a Reddit share link in link parse / inspiration add', () => {
  it('resolves and submits the canonical link', async () => {
    const t = await scene(() => redirect(`${POST}?share_id=abc&utm_source=share&utm_medium=web`));
    const { data } = await cli(t.rt, 'link', 'parse', SHARE, ...CONFIRM);
    expect(t.submittedUrls()).toEqual([POST]);
    expect(data.resolvedUrl).toBe(POST);
    expect(t.hops).toHaveLength(1);
    const hop = t.hops[0]!;
    expect(hop.url).toBe(SHARE);
    expect(hop.redirect).toBe('manual');
    expect(hop.headers.get('user-agent')).toBeTruthy();
    expect(hop.headers.get('cookie')).toBeNull();
    expect(hop.headers.get('authorization')).toBeNull();

    const library = await scene(() => redirect('/user/someone/comments/1y97aoz/'));
    const added = await cli(library.rt, 'inspiration', 'add', 'http://old.reddit.com/u/someone/s/agwdmFCKwP', ...CONFIRM);
    expect(library.hops[0]!.url).toBe('https://old.reddit.com/u/someone/s/agwdmFCKwP');
    expect(library.submittedUrls()).toEqual(['https://old.reddit.com/user/someone/comments/1y97aoz/']);
    expect(added.data.resolvedUrl).toBe('https://old.reddit.com/user/someone/comments/1y97aoz/');
  });

  it('a refused hop falls back to the original', async () => {
    for (const site of [() => new Response('blocked', { status: 403 }), () => { throw new TypeError('fetch failed'); }, () => new Response('home', { status: 200 })] as Site[]) {
      const t = await scene(site);
      const { code, data } = await cli(t.rt, 'link', 'parse', SHARE, ...CONFIRM);
      expect(t.submittedUrls()).toEqual([SHARE]);
      expect(data).not.toHaveProperty('resolvedUrl');
      // the platform's own answer then applies
      expect(code).toBe(1);
      expect(data).toMatchObject({ ok: false, code: 'LINK_UNSUPPORTED', error: 'open it in your browser and paste the full address' });
    }
  });

  it('a redirect to a foreign host is not followed', async () => {
    const t = await scene((request) => (request.url === SHARE ? redirect('https://evil.example/r/aww/comments/1yaynge/') : redirect(POST)));
    const { data } = await cli(t.rt, 'link', 'parse', SHARE, ...CONFIRM);
    expect(t.hops.map((hop) => hop.url)).toEqual([SHARE]);
    expect(t.submittedUrls()).toEqual([SHARE]);
    expect(data).not.toHaveProperty('resolvedUrl');

    const plain = await scene(() => redirect('http://www.reddit.com/r/aww/comments/1yaynge/'));
    await cli(plain.rt, 'link', 'parse', SHARE, ...CONFIRM);
    expect(plain.hops).toHaveLength(1);
    expect(plain.submittedUrls()).toEqual([SHARE]);
  });

  it('stops after five redirects that never reach a post', async () => {
    const t = await scene(() => redirect('https://www.reddit.com/r/aww/'));
    await cli(t.rt, 'link', 'parse', SHARE, ...CONFIRM);
    expect(t.hops).toHaveLength(5);
    expect(t.submittedUrls()).toEqual([SHARE]);
  });

  it('--dry-run shows the resolved link without sending', async () => {
    const t = await scene(() => redirect(POST));
    const { code, data } = await cli(t.rt, 'link', 'parse', SHARE, '--dry-run');
    expect(code).toBe(0);
    expect(data).toMatchObject({ ok: true, dryRun: true, resolvedUrl: POST, request: { body: { url: POST } } });
    expect(t.stub.requests).toEqual([]);
  });

  it('asks the site nothing for a link that is not a share link, or before the fee is authorized', async () => {
    const t = await scene(() => redirect(POST));
    await cli(t.rt, 'link', 'parse', POST, ...CONFIRM);
    await cli(t.rt, 'link', 'parse', 'https://v.redd.it/5jc29dfuyr4i1', ...CONFIRM);
    expect(t.submittedUrls()).toEqual([POST, 'https://v.redd.it/5jc29dfuyr4i1']);
    const unconfirmed = await cli(t.rt, 'link', 'parse', SHARE);
    expect(unconfirmed.code).toBe(2);
    expect(t.hops).toHaveLength(0);
  });
});
