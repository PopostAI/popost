import { compilePage } from '../../skills/popost/src/video/compile/page';
import type { StudioComment, StudioVersion } from '../../skills/popost/src/video/preview/studio-data';
import { createSession, type Sample } from './session';

const nativeFetch = window.fetch.bind(window);
const folder = new URL('./', location.href);
const project = new URL('project/', folder);
const draftKey = 'popost-showcase:' + folder.pathname;
const lang = document.documentElement.lang === 'zh-CN' ? 'zh' : 'en';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const unavailable = () => json({ ok: false, problems: [{
  level: 'error', at: '(demo)', message: lang === 'zh' ? '浏览器演示暂不支持此操作。' : 'This action is unavailable in the browser demo.',
}] }, 422);

function readDraft(): unknown {
  try { return JSON.parse(sessionStorage.getItem(draftKey) ?? 'null') ?? undefined; } catch { return undefined; }
}

// The same Studio uses these virtual URLs when it runs behind the local CLI server.
function mapProjectPath(input: string, base: string) {
  return input.startsWith('/project/') ? base + input.slice('/project/'.length) : input;
}

function start(sample: Sample) {
  const session = createSession(sample, lang, readDraft(), (source) => {
    try { sessionStorage.setItem(draftKey, JSON.stringify(source)); } catch { /* The active draft stays in memory. */ }
  });
  if (!session.state().resolved) throw new Error('Invalid showcase project');

  const versions: (StudioVersion & { source: unknown })[] = [];
  const comments: StudioComment[] = [];
  const hash = async () => Array.from(new Uint8Array(await crypto.subtle.digest(
    'SHA-256', new TextEncoder().encode(JSON.stringify(session.state().source)),
  )), (byte) => byte.toString(16).padStart(2, '0')).join('');

  async function read(path: string) {
    switch (path) {
      case '/api/state': return json(session.state());
      case '/api/source': return json(session.state().source);
      case '/api/schema': return nativeFetch(new URL('../schema.json', folder));
      case '/api/cloud/status': return json({ mode: 'off', configured: false });
      case '/api/export-options': return json({ premium: false, verified: false });
      case '/api/studio': return json({
        hash: await hash(), slots: session.slots(), comments,
        versions: versions.map(({ source: _source, ...version }) => version), lastExport: null,
      });
      default: return unavailable();
    }
  }
  async function edit(path: string, body: Record<string, unknown>) {
    switch (path) {
      case '/api/edit': return json(session.apply(body));
      case '/api/source': return json(session.replace(body.source, body.base));
      case '/api/undo': return json(session.travel(true));
      case '/api/redo': return json(session.travel(false));
      case '/api/studio/version':
        versions.unshift({ id: crypto.randomUUID(), created: Date.now(), name: String(body.name).slice(0, 100), source: session.state().source, hash: await hash() });
        break;
      case '/api/studio/restore': {
        const version = versions.find(({ id }) => id === body.id);
        return version ? json(session.replace(version.source)) : unavailable();
      }
      case '/api/studio/comment': {
        const comment = comments.find(({ id }) => id === body.id);
        if (comment && typeof body.resolved === 'boolean') comment.resolved = body.resolved;
        else if (typeof body.text === 'string' && body.text.trim() && typeof body.frame === 'number' && Number.isInteger(body.frame)) {
          comments.push({ id: crypto.randomUUID(), frame: body.frame, text: body.text.trim().slice(0, 4000), created: Date.now(), resolved: false });
        } else return unavailable();
        break;
      }
      default: return unavailable();
    }
    return json({ ok: true, state: session.state() });
  }

  function audioPath(input: string) {
    if (!input.startsWith('/project/')) return input;
    const file = decodeURIComponent(input.slice('/project/'.length));
    const audio = sample.audioFiles[file];
    return audio ? '/project/' + audio : input;
  }

  window.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const method = (init?.method ?? request.method).toUpperCase();
    const url = new URL(request.url);
    if (url.origin !== location.origin) return unavailable();
    if (url.pathname.startsWith('/api/')) {
      if (method === 'GET') return read(url.pathname);
      if (method === 'POST') {
        try {
          const body = request.body ? await request.json() as Record<string, unknown> : {};
          return await edit(url.pathname, body ?? {});
        } catch { return unavailable(); }
      }
      return unavailable();
    }
    if (method !== 'GET') return unavailable();
    return nativeFetch(mapProjectPath(audioPath(url.pathname), project.href) + url.search, { credentials: 'omit' });
  };
  // The event channel remains in the tab. Edits return the complete new state.
  window.EventSource = class extends EventTarget { close() {} } as unknown as typeof EventSource;

  function shellMedia(input: string) {
    if (input.startsWith('/api/thumbnail?')) {
      const frame = Number(new URL(input, folder).searchParams.get('frame'));
      const fps = session.state().resolved!.canvas.fps;
      const index = Math.max(0, Math.min(sample.thumbnailCount - 1, Math.floor(frame / fps / 2)));
      return new URL('thumbs/' + String(index).padStart(3, '0') + '.webp', folder).href;
    }
    if (input.startsWith(location.origin + '/project/')) input = input.slice(location.origin.length);
    return mapProjectPath(input, project.href);
  }
  const setAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    return setAttribute.call(this, name, name === 'src' ? shellMedia(this instanceof HTMLAudioElement ? audioPath(value) : value) : value);
  };
  const media = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')!;
  Object.defineProperty(HTMLMediaElement.prototype, 'src', {
    ...media, set(value: string) { media.set!.call(this, shellMedia(this instanceof HTMLAudioElement ? audioPath(value) : value)); },
  });

  const frame = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src')!;
  const previewUrls = new WeakMap<HTMLIFrameElement, string>();
  Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
    ...frame,
    get(this: HTMLIFrameElement) { return previewUrls.get(this) ?? frame.get!.call(this); },
    set(this: HTMLIFrameElement, value: string) {
      if (this.id !== 'page' || !value.startsWith('/page?')) { frame.set!.call(this, value); return; }
      previewUrls.set(this, new URL(value, folder).href);
      const current = session.state();
      void compilePage(current.resolved!, { nativeFootage: true }).then((html) => {
        if (current.generation !== session.state().generation) return;
        const base = project.href;
        const mediaBridge = '<script>(' + installStageMedia.toString() + ')(' + JSON.stringify(base).replace(/</g, '\\u003c') + ')</script>';
        this.srcdoc = html.replace('<head>', '<head><base href="' + base + '">' + mediaBridge);
      });
    },
  });

  const preference = Storage.prototype.getItem;
  Storage.prototype.getItem = function (key) {
    return key === 'popost-studio-language' ? lang : preference.call(this, key);
  };
  // The shell's language switch reloads the document. Keep the draft in the same tab.
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element) || !event.target.closest('#lang-toggle')) return;
    event.stopImmediatePropagation();
    location.replace(new URL(lang === 'zh' ? 'en.html' : 'zh.html', folder));
  }, true);
  document.addEventListener('studio:page-ready', () => {
    const footer = document.querySelector('.studio-footer');
    if (footer) {
      const label = document.createElement('span');
      label.textContent = lang === 'zh' ? '改动仅保存在当前标签页' : 'Edits stay in this tab';
      footer.replaceChildren('Popost Video Studio', label);
    }
  }, { once: true });
}

// The preview iframe has a separate realm. Native Studio footage uses root-relative URLs there.
function installStageMedia(base: string) {
  const media = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')!;
  Object.defineProperty(HTMLMediaElement.prototype, 'src', {
    ...media,
    set(value: string) { media.set!.call(this, value.startsWith('/project/') ? base + value.slice('/project/'.length) : value); },
  });
}

try {
  const response = await nativeFetch(new URL('sample.json', folder), { credentials: 'omit' });
  if (!response.ok) throw new Error('Unable to load sample');
  start(await response.json() as Sample);
  const script = document.createElement('script');
  script.src = new URL('../studio.js', folder).href;
  document.body.append(script);
} catch {
  const app = document.querySelector('#app');
  if (app) app.textContent = lang === 'zh' ? '案例加载失败，请刷新页面重试。' : 'Could not load this case. Refresh to try again.';
}
