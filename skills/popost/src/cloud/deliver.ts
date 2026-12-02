/**
 * Sync at final delivery, without an editor: a command that has just produced the finished output (`export --final`,
 * `popost video render`) pushes the project to the user's popost.ai account when one is connected and its cloud-sync
 * switch is on. The output is already written when this runs, and nothing here can fail the command: the outcome is a
 * field of its JSON.
 */
import { errorText } from '../core/util';
import type { Runtime } from '../runtime';
import type { CloudLang, CloudService } from './service';

export type CloudDelivery =
  | { readonly state: 'saved'; readonly webUrl: string }
  | { readonly state: 'failed'; readonly error: { readonly code: string; readonly message: string } }
  /** The account's switch is off: nothing was sent. `manageUrl` is the page on popost.ai where the user turns it on. */
  | { readonly state: 'paused'; readonly manageUrl?: string };

/**
 * Whether a command syncs its finished output itself. Not under a host that shows projects in its own editor (the
 * popost.ai workbench runs the Skill for its own Agent): the host keeps the project, and the credential it passes is its
 * own, so a sync from here would at best add a second copy of the project to the account and at worst report a failure
 * that is none. `present` leaves such a host alone in the same way.
 */
export const commandSyncs = (rt: Runtime): boolean => !rt.editorHost;

/**
 * The service's project, synced once. `undefined` when no account is connected or cloud sync is disabled for the command:
 * nothing was sent and the JSON says nothing about the cloud.
 */
export const deliverToCloud = async (service: CloudService, lang?: CloudLang): Promise<CloudDelivery | undefined> => {
  try {
    const mode = service.mode();
    if (mode === 'off' || mode === 'anonymous') return undefined;
    const status = await service.deliver(lang);
    if (status.mode === 'paused') return { state: 'paused', ...(status.manageUrl ? { manageUrl: status.manageUrl } : {}) };
    if (status.state === 'saved' && status.webUrl) return { state: 'saved', webUrl: status.webUrl };
    return { state: 'failed', error: status.error ?? { code: 'ERROR', message: 'the project was not synced' } };
  } catch (error) {
    return { state: 'failed', error: { code: 'ERROR', message: errorText(error) } };
  } finally {
    service.dispose();
  }
};
