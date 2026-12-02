import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createEditorController } from '../app';
import { FakeFrame, FakeStore, flush } from '../app/fakes';
import type { HostParams } from '../contracts';
import { I18nProvider } from './i18n';
import { Topbar } from './Topbar';

const PARAMS: HostParams = { popost: true, file: 'p1.html', ratio: null, lang: 'en', name: null, embedded: true, theme: null, store: 'browser' };

const topbar = async (lang: 'en' | 'zh', comparing: boolean): Promise<string> => {
  const controller = createEditorController({ store: new FakeStore(), frame: new FakeFrame(), params: { ...PARAMS, lang } });
  await controller.start();
  await flush();
  return renderToStaticMarkup(
    <I18nProvider lang={lang}>
      <Topbar controller={controller} snap={controller.getSnapshot()} onSize={() => undefined} comparing={comparing} onCompare={() => undefined} canCompare />
    </I18nProvider>,
  );
};

describe('Topbar compare toggle', () => {
  // The button shows only its icon in a narrow panel, so the hover text has to say what a click does.
  it('says on hover that a click opens the comparison', async () => {
    expect(await topbar('zh', false)).toContain('title="点击查看复刻对比"');
    expect(await topbar('en', false)).toContain('title="Click to compare with the reference"');
  });

  it('says on hover that a click hides it while comparing', async () => {
    expect(await topbar('zh', true)).toContain('title="点击收起复刻对比"');
  });
});
