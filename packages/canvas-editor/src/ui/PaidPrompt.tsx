import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { CloudAdapter } from '../contracts';
import { projectRequest } from '../host/project-tools';
// The state machine is shared with the video Studio, whose shell is built from the Skill's sources: it lives there.
import { PaidGate } from '../../../../skills/popost/src/cloud/paid-gate';
import type { PaidAccess, PaidGateApi, PaidPrompt as Prompt, PaidSnapshot } from '../../../../skills/popost/src/cloud/paid-gate';
import { Icon } from './icons';
import { dictionaries, useT } from './i18n';
import type { Lang, MessageKey } from './i18n';

type Fetch = typeof fetch;

const json = async (fetchImpl: Fetch, url: string, body?: unknown): Promise<Record<string, unknown>> => {
  const response = await fetchImpl(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
  const data = (await response.json()) as Record<string, unknown>;
  if (!response.ok || data.ok === false) throw Object.assign(new Error(typeof data.error === 'string' ? data.error : `HTTP ${response.status}`), typeof data.code === 'string' ? { code: data.code } : {});
  return data;
};

/** The local service's answer (`GET /api/export-options`); one from before `state` existed has `premium` only. */
export const localAccess = (data: Record<string, unknown>, lang: Lang): PaidAccess => {
  const state = data.state === 'paid' || data.state === 'free' || data.state === 'unknown' ? data.state : data.premium === true ? 'paid' : 'unknown';
  return {
    state,
    connected: data.connected === true || state !== 'unknown',
    pricingUrl: typeof data.pricingUrl === 'string' ? data.pricingUrl : `https://popost.ai/${lang}/pricing`,
    canOpenExternal: data.canOpenExternal === true,
    canConnect: data.canConnect === true,
  };
};

/** The local editor: the skill service knows the account, connects it and opens pages in the system browser. */
export const localPaidApi = (lang: Lang, cloud: CloudAdapter | undefined, fetchImpl: Fetch = (input, init) => fetch(input, init)): PaidGateApi => ({
  access: async (fresh) => localAccess(await json(fetchImpl, `/api/export-options?lang=${lang}${fresh ? '&fresh=1' : ''}`), lang),
  openPricing: async () => {
    const data = await json(fetchImpl, '/api/open-pricing', { lang });
    return { opened: data.opened === true, url: String(data.url ?? '') };
  },
  ...(cloud
    ? {
        connect: async () => {
          const started = await cloud.start(lang, { open: true });
          return started.connected ? started : { connected: false as const, authorizeUrl: started.authorizeUrl, userCode: started.userCode, opened: started.opened === true };
        },
        connection: async () => {
          const status = await cloud.status();
          return { waiting: status.state === 'waiting', ...(status.connect ? { connect: status.connect } : {}), ...(status.state === 'failed' ? { error: status.error?.code ?? 'ERROR' } : {}) };
        },
      }
    : {}),
});

/** A hosted editor: the host is signed in and answers `export-options`; pricing is a page of the same site. */
export const hostPaidApi = (lang: Lang): PaidGateApi => ({
  access: async () => {
    const { premium } = await projectRequest<{ premium: boolean }>('export-options');
    return { state: premium ? 'paid' : 'free', connected: true, pricingUrl: `/${lang}/pricing`, canOpenExternal: false, canConnect: false };
  },
});

export interface PaidGateHandle<Id> extends PaidSnapshot<Id> {
  readonly gate: PaidGate<Id>;
}

/** One gate for all paid options of a panel. It reads the access when the panel opens and when the window gets the focus back. */
export function usePaidGate<Id>(api: PaidGateApi, onUnlock?: (id: Id) => void): PaidGateHandle<Id> {
  // The callback of the latest render is the one called; the gate itself lives as long as the api.
  const [callback] = useState(() => ({ current: onUnlock }));
  useEffect(() => {
    callback.current = onUnlock;
  }, [callback, onUnlock]);
  const gate = useMemo(() => new PaidGate<Id>(api, { onUnlock: (id) => callback.current?.(id) }), [api, callback]);
  useEffect(() => {
    void gate.load();
    const recheck = () => void gate.recheck();
    const visible = () => {
      if (document.visibilityState === 'visible') recheck();
    };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', visible);
      gate.dispose();
    };
  }, [gate]);
  const snapshot = useSyncExternalStore(gate.subscribe, gate.snapshot, gate.snapshot);
  return { ...snapshot, gate };
}

/** The mark on a paid option while it is locked. */
export function PaidMark() {
  const t = useT();
  return <span className="export-lock" role="img" aria-label={t('export.paid')} title={t('export.paid')}><Icon name="lock" size={14} /></span>;
}

/** The address of a page to open in a browser. `copyOnly`: the page was opened already, so one button to copy it is enough. */
function LinkField({ url, label, copyOnly = false }: { url: string; label: string; copyOnly?: boolean }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      /* the field below is there for a manual copy */
    }
  }, [url]);
  return (
    <div className="paid-link">
      {!copyOnly && <input readOnly value={url} aria-label={label} onFocus={(event) => event.currentTarget.select()} />}
      <button type="button" className="btn" onClick={() => void copy()}>{t(copied ? 'cloud.linkCopied' : 'cloud.copyLink')}</button>
      {/* The last resort: a new tab of whatever shows this editor. */}
      {!copyOnly && <a className="btn" href={url} target="_blank" rel="noopener noreferrer">{t('cloud.open')}</a>}
    </div>
  );
}

const connectError = (code: string): MessageKey => {
  const key = `cloud.error.${code}` as MessageKey;
  return key in dictionaries.en ? key : 'paid.connectFailed';
};

/** The inline prompt under a paid option; pure, so every state can be rendered without a service. */
export function PaidPromptView<Id>({ prompt, onConnect, onPricing, onRetry }: {
  prompt: Prompt<Id>; onConnect(): void; onPricing(): void; onRetry(): void;
}) {
  const t = useT();
  const waiting = (key: MessageKey) => <p><i className="spinner small" />{t(key)}</p>;
  if (prompt.kind === 'checking') return <div className="paid-prompt" role="status">{waiting('paid.checking')}</div>;
  if (prompt.kind === 'retry')
    return (
      <div className="paid-prompt" role="status">
        <p>{t('paid.unknown')}</p>
        <div className="paid-actions"><button type="button" className="btn" disabled={prompt.busy} onClick={onRetry}>{t('cloud.retry')}</button></div>
      </div>
    );
  if (prompt.kind === 'connect')
    return (
      <div className="paid-prompt" role="status">
        <p>{t(prompt.canConnect ? 'paid.connect' : 'cloud.error.CONNECT_UNAVAILABLE')}</p>
        {prompt.error && <p className="paid-error">{t(connectError(prompt.error))}</p>}
        {prompt.canConnect
          ? <div className="paid-actions"><button type="button" className="btn primary" disabled={prompt.busy} onClick={onConnect}>{prompt.busy && <i className="spinner small" />}{t('paid.connectAction')}</button></div>
          : <LinkField url={prompt.pricingUrl} label={t('paid.pricingLink')} />}
      </div>
    );
  if (prompt.kind === 'waiting')
    return (
      <div className="paid-prompt" role="status">
        {waiting(prompt.opened ? 'paid.approve' : 'paid.approveLink')}
        <p>{t('paid.code')} <code className="cloud-code" title={t('cloud.codeTitle')}>{prompt.userCode}</code></p>
        <LinkField url={prompt.authorizeUrl} label={t('cloud.loginLink')} copyOnly={prompt.opened} />
      </div>
    );
  if (prompt.via === 'tab')
    return (
      <div className="paid-prompt" role="status">
        <p>{t('paid.upgrade')}</p>
        <div className="paid-actions"><a className="btn primary" href={prompt.url} target="_blank" rel="noopener noreferrer">{t('paid.plans')}</a></div>
      </div>
    );
  const showLink = prompt.via === 'link' || prompt.opened === false;
  return (
    <div className="paid-prompt" role="status">
      <p>{t(prompt.opened ? 'paid.opened' : showLink ? 'paid.openLink' : 'paid.upgrade')}</p>
      {showLink
        ? <LinkField url={prompt.url} label={t('paid.pricingLink')} />
        : <div className="paid-actions"><button type="button" className={prompt.opened ? 'btn' : 'btn primary'} disabled={prompt.busy} onClick={onPricing}>{prompt.busy && <i className="spinner small" />}{t(prompt.opened ? 'paid.plansAgain' : 'paid.plans')}</button></div>}
    </div>
  );
}

/** The prompt of `id`, when that is the option the user asked for. */
export function PaidPrompt<Id>({ handle, id }: { handle: PaidGateHandle<Id>; id: Id }) {
  const { prompt, gate } = handle;
  if (!prompt || prompt.id !== id) return null;
  return <PaidPromptView prompt={prompt} onConnect={() => void gate.connect()} onPricing={() => void gate.openPricing()} onRetry={() => void gate.recheck()} />;
}
