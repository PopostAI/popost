import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEditorController } from '../app';
import { FakeFrame, FakeStore, flush } from '../app/fakes';
import type { CloudAdapter, CloudStatus, HostParams } from '../contracts';
import { ExportPanel } from './ExportPanel';
import { I18nProvider } from './i18n';
import type { Lang } from './i18n';
import type { PaidPrompt } from '../../../../skills/popost/src/cloud/paid-gate';
import { localAccess, PaidPromptView } from './PaidPrompt';
import { ToastProvider } from './toasts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PRICING = 'https://popost.ai/en/pricing';
const LINK = 'https://popost.ai/workspace/device?code=BBBB-2222';
const noop = (): void => undefined;
const view = (prompt: PaidPrompt<string>, lang: Lang = 'en'): string =>
  renderToStaticMarkup(<I18nProvider lang={lang}><PaidPromptView prompt={prompt} onConnect={noop} onPricing={noop} onRetry={noop} /></I18nProvider>);

describe('PaidPromptView states', () => {
  const prompts: PaidPrompt<string>[] = [
    { kind: 'checking', id: 'x' },
    { kind: 'retry', id: 'x', busy: false },
    { kind: 'connect', id: 'x', canConnect: true, busy: false, pricingUrl: PRICING },
    { kind: 'connect', id: 'x', canConnect: false, busy: false, pricingUrl: PRICING },
    { kind: 'waiting', id: 'x', authorizeUrl: LINK, userCode: 'BBBB-2222', opened: true },
    { kind: 'pricing', id: 'x', url: PRICING, via: 'service', busy: false },
    { kind: 'pricing', id: 'x', url: PRICING, via: 'service', busy: false, opened: true },
    { kind: 'pricing', id: 'x', url: PRICING, via: 'service', busy: false, opened: false },
    { kind: 'pricing', id: 'x', url: PRICING, via: 'link', busy: false },
    { kind: 'pricing', id: 'x', url: '/en/pricing', via: 'tab', busy: false },
  ];

  it('not connected: one button connects the account; where that is impossible the pricing address is offered', () => {
    const connect = view(prompts[2]!);
    expect(connect).toContain('Connect your popost.ai account to use paid options.');
    expect(connect).toContain('>Connect account</button>');
    expect(connect).not.toContain('href=');
    expect(view(prompts[2]!, 'zh')).toContain('连接账号');
    const off = view(prompts[3]!);
    expect(off).toContain('An account cannot be connected from here.');
    expect(off).toContain(`value="${PRICING}"`);
    expect(view({ kind: 'connect', id: 'x', canConnect: true, busy: false, pricingUrl: PRICING, error: 'CONNECT_DENIED' })).toContain('The connection was declined.');
    expect(view({ kind: 'connect', id: 'x', canConnect: true, busy: false, pricingUrl: PRICING, error: 'WHATEVER' })).toContain('Could not connect the account. Try again.');
  });

  it('waiting: the code and the approval link, like the cloud button', () => {
    const html = view(prompts[4]!);
    expect(html).toContain('Approve the connection in your browser.');
    expect(html).toContain('<code class="cloud-code" title="Check that popost.ai shows this code, then allow the connection">BBBB-2222</code>');
    expect(html).toContain('Copy link');
    expect(html).not.toContain('<input'); // the browser opened: the code and a way to copy the link are enough
    expect(html).not.toContain('href=');
    const closed = view({ kind: 'waiting', id: 'x', authorizeUrl: LINK, userCode: 'BBBB-2222', opened: false });
    expect(closed).toContain('Open this link in your browser and approve.');
    expect(closed).toContain(`value="${LINK}"`);
    expect(view(prompts[4]!, 'zh')).toContain('请在浏览器中允许连接。');
  });

  it('free on a local editor: a button for the service to open the plans, never a link that would open in the panel', () => {
    const html = view(prompts[5]!);
    expect(html).toContain('This is a paid feature.');
    expect(html).toContain('>See plans</button>');
    expect(html).not.toContain('href=');
    expect(view(prompts[5]!, 'zh')).toContain('查看套餐');
    const opened = view(prompts[6]!);
    expect(opened).toContain('Plans opened in your browser. This unlocks by itself after you upgrade.');
    expect(opened).toContain('>Open again</button>');
  });

  it('no browser could be opened: the address with copy, and a plain link as the last resort', () => {
    for (const prompt of [prompts[7]!, prompts[8]!]) {
      const html = view(prompt);
      expect(html).toContain('Open the plans in your browser:');
      expect(html).toContain(`value="${PRICING}"`);
      expect(html).toContain('Copy link');
      expect(html).toContain(`<a class="btn" href="${PRICING}" target="_blank" rel="noopener noreferrer">Open</a>`);
    }
  });

  it('hosted: the plans open in a new tab of the same site', () => {
    expect(view(prompts[9]!)).toContain('<a class="btn primary" href="/en/pricing" target="_blank" rel="noopener noreferrer">See plans</a>');
  });

  it('never shows a sparkle, a gem, a pulsing dot or any glow in any state', () => {
    for (const prompt of prompts) for (const lang of ['en', 'zh'] as const) expect(view(prompt, lang), prompt.kind).not.toMatch(/state-dot|pulse|sparkle|glow|magic|star|gem/);
  });
});

describe('localAccess', () => {
  it('reads the service answer, and an answer from before the state existed', () => {
    expect(localAccess({ state: 'free', connected: true, premium: false, pricingUrl: PRICING, canOpenExternal: true, canConnect: false }, 'en')).toEqual({ state: 'free', connected: true, pricingUrl: PRICING, canOpenExternal: true, canConnect: false });
    expect(localAccess({ premium: true }, 'zh')).toMatchObject({ state: 'paid', connected: true, pricingUrl: 'https://popost.ai/zh/pricing' });
    expect(localAccess({ premium: false }, 'en')).toMatchObject({ state: 'unknown', connected: false, canConnect: false });
  });
});

const PARAMS: HostParams = { popost: true, file: 'p1.html', ratio: null, lang: 'en', name: null, embedded: true, theme: null, store: 'browser' };

describe('ExportPanel paid options (local editor)', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  /** The local service: what `/api/export-options` answers, and what it was asked to open. */
  const service = { access: {} as Record<string, unknown>, opened: [] as unknown[], reads: [] as string[] };
  const anonymous: CloudStatus = { ok: true, mode: 'anonymous', state: 'idle', dirty: true, canOpenExternal: true };
  let cloudStatus: CloudStatus = anonymous;
  const cloud = {
    mode: 'anonymous',
    status: async () => cloudStatus,
    start: vi.fn(async () => {
      cloudStatus = { ...anonymous, state: 'waiting', connect: { authorizeUrl: LINK, userCode: 'BBBB-2222', expiresAt: '' } };
      return { connected: false, authorizeUrl: LINK, userCode: 'BBBB-2222', expiresAt: '', opened: true };
    }),
    push: vi.fn(),
  } as unknown as CloudAdapter & { start: ReturnType<typeof vi.fn> };
  const answer = (state: 'unknown' | 'free' | 'paid') => ({ ok: true, state, connected: state !== 'unknown', premium: state === 'paid', verified: state !== 'unknown', pricingUrl: PRICING, canOpenExternal: true, canConnect: state === 'unknown' });

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    service.access = answer('unknown');
    service.opened = [];
    service.reads = [];
    cloudStatus = anonymous;
    cloud.start.mockClear();
    vi.stubGlobal('open', vi.fn());
    // happy-dom lays nothing out; the menu closes itself when its anchor is outside the panel
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, top: 0, left: 0, right: 200, bottom: 100, width: 200, height: 100, toJSON: () => ({}) });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/export-options')) {
        service.reads.push(url);
        return Response.json(service.access);
      }
      if (url === '/api/open-pricing') {
        service.opened.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true, opened: true, url: PRICING });
      }
      return Response.json({ ok: false }, { status: 404 });
    }));
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    document.body.querySelectorAll('#pop-export, #export-options').forEach((node) => node.remove());
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const mount = async () => {
    const store = new FakeStore();
    store.cloud = cloud;
    const controller = createEditorController({ store, frame: new FakeFrame(), params: PARAMS });
    await controller.start();
    await flush();
    await act(async () => {
      root.render(
        <I18nProvider lang="en"><ToastProvider>
          <ExportPanel local controller={controller} snap={controller.getSnapshot()} customName="My post" onNameChange={noop} onClose={noop} />
        </ToastProvider></I18nProvider>,
      );
    });
    await tick(0);
  };
  const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const click = async (text: string, scope: ParentNode = document.body) => {
    const button = [...scope.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
    if (!button) throw new Error(`no button "${text}" in ${document.body.innerHTML}`);
    await act(async () => {
      button.click();
    });
    await tick(0);
  };
  const panel = () => document.getElementById('pop-export')!;
  const menu = () => document.getElementById('export-options');
  const rowButton = (label: string) => [...panel().querySelectorAll('.export-row')].find((row) => row.textContent?.includes(label))!.querySelector('button')!;
  const openMenu = async (label: string) => {
    await act(async () => rowButton(label).click());
    await tick(0);
  };

  it('not connected -> connect -> free -> pricing in the system browser -> paid: the option selects itself, the other settings stay', async () => {
    await mount();
    // a free format first: it must survive everything that follows
    await openMenu('File format');
    await click('JPG', menu()!);
    expect(rowButton('File format').textContent).toContain('JPG');

    await openMenu('Resolution');
    expect(menu()!.querySelectorAll('.export-lock')).toHaveLength(3);
    await click('2×', menu()!);
    expect(rowButton('Resolution').textContent).toContain('1×'); // locked: not selected
    expect(menu()!.textContent).toContain('Connect your popost.ai account to use paid options.');

    await click('Connect account', menu()!);
    expect(cloud.start).toHaveBeenCalledWith('en', { open: true });
    expect(window.open).not.toHaveBeenCalled();
    expect(menu()!.querySelector('code')?.textContent).toBe('BBBB-2222');
    expect(menu()!.textContent).toContain('Approve the connection in your browser.');

    // approved on popost.ai: the service is connected, on the free plan
    cloudStatus = { ...anonymous, mode: 'keyed' };
    service.access = answer('free');
    await tick(2000);
    expect(menu()!.textContent).toContain('This is a paid feature.');
    expect(menu()!.querySelector('code')).toBeNull();

    await click('See plans', menu()!);
    expect(service.opened).toEqual([{ lang: 'en' }]);
    expect(window.open).not.toHaveBeenCalled();
    expect(menu()!.textContent).toContain('Plans opened in your browser.');
    expect(menu()!.querySelector('.paid-prompt a')).toBeNull();

    // the user pays and comes back to the editor's window
    service.access = answer('paid');
    await act(async () => void window.dispatchEvent(new Event('focus')));
    await tick(0);
    expect(service.reads.at(-1)).toContain('fresh=1');
    expect(rowButton('Resolution').textContent).toContain('2×');
    expect(rowButton('File format').textContent).toContain('JPG');
    expect(panel().textContent).toContain('My post');
    expect(document.querySelectorAll('.export-lock')).toHaveLength(0);
    expect(document.querySelector('.paid-prompt')).toBeNull();
  });

  it('paid from the start: no lock, no prompt, the option is selected on the click', async () => {
    service.access = answer('paid');
    await mount();
    await openMenu('File format');
    expect(menu()!.querySelectorAll('.export-lock')).toHaveLength(0);
    await click('PDF', menu()!);
    expect(rowButton('File format').textContent).toContain('PDF');
    expect(document.querySelector('.paid-prompt')).toBeNull();
    expect(service.opened).toEqual([]);
  });

  it('the paid formats are gated the same way, and the prompt survives closing the menu', async () => {
    service.access = answer('free');
    await mount();
    await openMenu('File format');
    expect(menu()!.querySelectorAll('.export-lock')).toHaveLength(3);
    await click('SVG', menu()!);
    expect(rowButton('File format').textContent).toContain('PNG');
    expect(menu()!.textContent).toContain('This is a paid feature.');
    await openMenu('File format'); // closes the menu
    expect(menu()).toBeNull();
    service.access = answer('paid');
    await tick(5000);
    expect(rowButton('File format').textContent).toContain('SVG');
  });
});
