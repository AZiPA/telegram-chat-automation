import { DEBUG_RAW_UPDATES, getOwnerId, isOwner } from '../lib/config.js';
import { logRawUpdate } from '../lib/db/maintenance.js';
import { answerCallbackQuery } from '../lib/delivery/interactiveClient.js';
import {
  MEDIA_CHUNK_CALLBACK_PREFIX,
  handleMediaChunkCallback,
} from '../lib/delivery/mediaChunkRunner.js';
import {
  SETTINGS_CALLBACK_PREFIX,
  handleSettingsCallback,
} from '../lib/settings/ui.js';

const CALLBACK_ROUTES = [
  { prefix: SETTINGS_CALLBACK_PREFIX, handle: handleSettingsCallback },
  { prefix: MEDIA_CHUNK_CALLBACK_PREFIX, handle: handleMediaChunkCallback },
];

/**
 * Entry point for `callback_query` updates (interactive Settings menus and future
 * Phase 3B/3C `mc:` media chunk & `md:` markdown export buttons).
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
  const isSettingsAction = data.startsWith(SETTINGS_CALLBACK_PREFIX);
  const isMediaChunkAction = data.startsWith(MEDIA_CHUNK_CALLBACK_PREFIX);

  const msg = query.message;
  if (!msg || msg.date === 0 || typeof msg.message_id !== 'number') {
    const expiredText = isSettingsAction
      ? 'This menu expired. Send /settings to reopen.'
      : isMediaChunkAction
        ? 'This media batch button has expired.'
        : 'This button has expired.';
    await answerCallbackQuery(query.id, { text: expiredText });
    return;
  }

  if (msg.chat?.type !== 'private') {
    const privateText = isSettingsAction
      ? 'Settings are only available in private chat.'
      : 'This action is only available in private chat.';
    await answerCallbackQuery(query.id, { text: privateText });
    return;
  }

  const route = CALLBACK_ROUTES.find((entry) => data.startsWith(entry.prefix));

  if (!route) {
    await answerCallbackQuery(query.id, {
      text: 'Action unavailable or expired.',
    });
    return;
  }

  let answered = false;
  try {
    await route.handle(query, ownerId, {
      markAnswered: () => {
        answered = true;
      },
    });
  } catch (err) {
    console.error('[callback_query] Route failed:', err?.message ?? err);
    if (!answered) {
      await answerCallbackQuery(query.id, { text: 'Something went wrong.' });
    }
  }
}
