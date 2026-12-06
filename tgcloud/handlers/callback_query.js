import { DEBUG_RAW_UPDATES, getOwnerId, isOwner } from '../lib/config.js';
import { logRawUpdate } from '../lib/db/maintenance.js';
import { answerCallbackQuery } from '../lib/delivery/interactiveClient.js';
import {
  MARKDOWN_CALLBACK_PREFIX,
  handleMarkdownCallback,
} from '../lib/delivery/markdownCallback.js';
import {
  MEDIA_CHUNK_CALLBACK_PREFIX,
  handleMediaChunkCallback,
} from '../lib/delivery/mediaChunkRunner.js';
import {
  SETTINGS_CALLBACK_PREFIX,
  handleSettingsCallback,
} from '../lib/settings/ui.js';

const DEFAULT_EXPIRED_TEXT = 'This button has expired.';
const DEFAULT_PRIVATE_ONLY_TEXT = 'This action is only available in private chat.';
const UNKNOWN_ACTION_TEXT = 'Action unavailable or expired.';

/**
 * Declarative callback route descriptor registry. Future inline callback actions
 * (e.g. `md:` Markdown export buttons) plug in by appending a descriptor without
 * adding hardcoded prefix checks to handler guards.
 *
 * @type {ReadonlyArray<{
 *   prefix: string,
 *   requirePrivate: boolean,
 *   expiredText: string,
 *   privateOnlyText: string,
 *   handle: (query: object, ownerId: number, routeCtx: { markAnswered: () => void, routePrefix: string }) => Promise<void>,
 * }>}
 */
const CALLBACK_ROUTES = Object.freeze([
  Object.freeze({
    prefix: SETTINGS_CALLBACK_PREFIX,
    requirePrivate: true,
    expiredText: 'This menu expired. Send /settings to reopen.',
    privateOnlyText: 'Settings are only available in private chat.',
    handle: handleSettingsCallback,
  }),
  Object.freeze({
    prefix: MEDIA_CHUNK_CALLBACK_PREFIX,
    requirePrivate: true,
    expiredText: 'This media batch button has expired.',
    privateOnlyText: DEFAULT_PRIVATE_ONLY_TEXT,
    handle: handleMediaChunkCallback,
  }),
  Object.freeze({
    prefix: MARKDOWN_CALLBACK_PREFIX,
    requirePrivate: true,
    expiredText: 'This export button has expired.',
    privateOnlyText: DEFAULT_PRIVATE_ONLY_TEXT,
    handle: handleMarkdownCallback,
  }),
]);

function resolveCallbackRoute(data) {
  if (typeof data !== 'string' || data.length === 0) return null;
  return CALLBACK_ROUTES.find((entry) => data.startsWith(entry.prefix)) ?? null;
}

/**
 * Entry point for `callback_query` updates (interactive Settings menus, `mc:` media
 * chunk continuation buttons, and future inline actions registered in `CALLBACK_ROUTES`).
 *
 * @param {object} query
 * @param {object} [ctx]
 * @returns {Promise<void>}
 */
export default async function (query, ctx) {
  if (DEBUG_RAW_UPDATES) {
    await logRawUpdate('callback_query', ctx?.update ?? query);
  }

  if (!query || typeof query.id !== 'string' || query.id.length === 0) return;

  const ownerId = await getOwnerId();
  if (ownerId === null) {
    console.warn('[auth] owner_id is not seeded in settings table yet');
    return;
  }

  if (!isOwner(query.from?.id, ownerId)) return;

  const data = typeof query.data === 'string' ? query.data : '';
  const route = resolveCallbackRoute(data);

  const msg = query.message;
  if (!msg || msg.date === 0 || typeof msg.message_id !== 'number' || msg.chat?.id == null) {
    if (route) {
      console.warn('[callback_query] Message expired or inaccessible', {
        prefix: route.prefix,
        hasMsg: Boolean(msg),
        date: msg?.date ?? null,
        hasMessageId: typeof msg?.message_id === 'number',
        hasChatId: msg?.chat?.id != null,
      });
    }
    await answerCallbackQuery(query.id, {
      text: route?.expiredText ?? DEFAULT_EXPIRED_TEXT,
    });
    return;
  }

  const requirePrivate = route ? route.requirePrivate !== false : true;
  if (requirePrivate && msg.chat?.type !== 'private') {
    await answerCallbackQuery(query.id, {
      text: route?.privateOnlyText ?? DEFAULT_PRIVATE_ONLY_TEXT,
    });
    return;
  }

  if (!route) {
    await answerCallbackQuery(query.id, {
      text: UNKNOWN_ACTION_TEXT,
    });
    return;
  }

  let answered = false;
  try {
    await route.handle(query, ownerId, {
      markAnswered: () => {
        answered = true;
      },
      routePrefix: route.prefix,
    });
  } catch (err) {
    console.error('[callback_query] Route failed:', {
      prefix: route.prefix,
      name: err?.name ?? 'Error',
      code: err?.code ?? null,
      message: err?.message ?? String(err),
    });
    if (!answered) {
      await answerCallbackQuery(query.id, { text: 'Something went wrong.' });
    }
  }
}
