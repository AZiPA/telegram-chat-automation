import { isOwner } from '../config.js';
import { listOwnerConnections } from '../db/connectionRepo.js';
import { replyToPrivateMessage, sendHtmlMessage } from '../delivery/client.js';
import { answerCallbackQuery, editMessageText } from '../delivery/interactiveClient.js';
import { escapeHtml } from '../media/formatting.js';
import {
  CATEGORY_ORDER,
  SETTINGS_CATEGORIES,
  coerceSettingInput,
  formatSettingValueLabel,
  getCategoryDefinition,
  getSettingDefinition,
  getSettingsByCategory,
} from './registry.js';
import { getAllSettings, resetCategorySettings, setSetting } from './service.js';

export const SETTINGS_CALLBACK_PREFIX = 'cfg:';

const OPTION_PREFIX_LABELS = {
  textReportFormat: 'Format: ',
  markdownButton: '.md Btn: ',
  richIncomingMedia: 'Rich: ',
  batchMediaMode: 'Batch: ',
  mediaChunkBudget: 'Chunk: ',
};

async function hasDeleteAllPermission(ownerId) {
  const conns = await listOwnerConnections(ownerId);
  const activeConn = conns.find((conn) => conn.isEnabled === true);
  return Boolean((activeConn?.rights ?? {}).can_delete_all_messages);
}

function buildSettingButtonRow(def, currentValue) {
  if (def.type === 'boolean') {
    const enabled = Boolean(currentValue);
    const shortLabel = def.key === 'markdownFallback' ? '.md Fallback' : 'Auto-Delete Reply';
    return [
      {
        text: `${shortLabel}: ${enabled ? '✅ On' : '❌ Off'}`,
        callback_data: `cfg:set:${def.key}:${enabled ? 'false' : 'true'}`,
      },
    ];
  }

  if (def.type === 'trigger_string') {
    return def.presets.map((preset) => ({
      text: `${currentValue === preset ? '✅ ' : ''}${preset}`,
      callback_data: `cfg:set:${def.key}:${preset}`,
    }));
  }

  const prefix = OPTION_PREFIX_LABELS[def.key] ?? '';
  return def.options.map((opt, idx) => ({
    text: `${currentValue === opt.value ? '✅ ' : ''}${idx === 0 && prefix ? `${prefix}${opt.label}` : opt.label}`,
    callback_data: `cfg:set:${def.key}:${String(opt.value)}`,
  }));
}

function buildHomeView(values) {
  const fmt = (k) => escapeHtml(formatSettingValueLabel(k, values[k]));
  const lines = [
    '⚙️ <b>Bot Settings</b>',
    '',
    SETTINGS_CATEGORIES.reports.title,
    `• Format: <b>${fmt('textReportFormat')}</b> | .md Fallback: <b>${values.markdownFallback ? 'On' : 'Off'}</b> | .md Button: <b>${fmt('markdownButton')}</b>`,
    '',
    SETTINGS_CATEGORIES.media.title,
    `• Rich Media: <b>${fmt('richIncomingMedia')}</b> | Batch: <b>${fmt('batchMediaMode')}</b> | Chunk: <b>${escapeHtml(String(values.mediaChunkBudget))}</b>`,
    '',
    SETTINGS_CATEGORIES.view_once.title,
    `• Trigger: <code>${escapeHtml(values.viewOnceTrigger)}</code> | Auto-Delete: <b>${values.viewOnceAutoDelete ? 'On' : 'Off'}</b>`,
    '',
    'Select a category below to customize:',
  ];

  const rows = CATEGORY_ORDER.map((catId) => [
    { text: SETTINGS_CATEGORIES[catId].buttonLabel, callback_data: `cfg:cat:${catId}` },
  ]);
  rows.push([{ text: '✖️ Close', callback_data: 'cfg:close' }]);
  return { html: lines.join('\n'), replyMarkup: { inline_keyboard: rows } };
}

function buildCategoryView(category, values, canDeleteAll) {
  const defs = getSettingsByCategory(category.id);
  const lines = [`<b>${escapeHtml(category.title)}</b>`, escapeHtml(category.description), ''];

  for (const def of defs) {
    const val = values[def.key];
    const display =
      def.type === 'trigger_string'
        ? `<code>${escapeHtml(val)}</code>`
        : `<b>${escapeHtml(formatSettingValueLabel(def.key, val))}</b>`;
    lines.push(`• <b>${escapeHtml(def.label)}:</b> ${display}`);
  }

  if (category.id === 'view_once') {
    lines.push('', '• <i>Tip:</i> Use <code>/trigger &lt;text&gt;</code> for any custom trigger string.');
    if (canDeleteAll === false) {
      lines.push('• ⚠️ <code>can_delete_all_messages</code> is disabled in Business settings; auto-delete requires it.');
    }
  }

  const rows = defs.map((def) => buildSettingButtonRow(def, values[def.key]));
  rows.push([
    { text: '↺ Reset', callback_data: `cfg:rst:${category.id}` },
    { text: '⬅️ Back', callback_data: 'cfg:home' },
    { text: '✖️ Close', callback_data: 'cfg:close' },
  ]);
  return { html: lines.join('\n'), replyMarkup: { inline_keyboard: rows } };
}

/** Pure builder returning `{ html, replyMarkup }` for `'home'`, `'closed'`, or `'cat:<id>'`. */
export function buildSettingsView(screen, state) {
  if (screen === 'closed') {
    return {
      html: '⚙️ <b>Settings closed.</b>\nSend /settings anytime to reopen.',
      replyMarkup: { inline_keyboard: [] },
    };
  }
  const values = state?.values ?? {};
  if (typeof screen === 'string' && screen.startsWith('cat:')) {
    const category = getCategoryDefinition(screen.slice(4));
    if (category) return buildCategoryView(category, values, state?.canDeleteAll);
  }
  return buildHomeView(values);
}

function parseSettingsAction(data) {
  if (typeof data !== 'string' || !data.startsWith(SETTINGS_CALLBACK_PREFIX)) return null;
  if (data === 'cfg:open') return { type: 'open' };
  if (data === 'cfg:home') return { type: 'home' };
  if (data === 'cfg:close') return { type: 'close' };
  if (data.startsWith('cfg:cat:')) return { type: 'cat', categoryId: data.slice(8) };
  if (data.startsWith('cfg:rst:')) return { type: 'rst', categoryId: data.slice(8) };
  if (data.startsWith('cfg:set:')) {
    const rest = data.slice(8);
    const sepIdx = rest.indexOf(':');
    if (sepIdx <= 0) return null;
    return { type: 'set', key: rest.slice(0, sepIdx), rawValue: rest.slice(sepIdx + 1) };
  }
  return null;
}

async function editCategoryScreen(chatId, messageId, categoryId, ownerId, valuesPromise, label) {
  const [values, canDeleteAll] = await Promise.all([
    valuesPromise,
    categoryId === 'view_once' ? hasDeleteAllPermission(ownerId) : Promise.resolve(true),
  ]);
  const view = buildSettingsView(`cat:${categoryId}`, { values, canDeleteAll });
  return await editMessageText(chatId, messageId, view.html, { replyMarkup: view.replyMarkup, label });
}

/** Handles the owner `/settings` command in private chat, opening the Settings Category Hub. */
export async function handleSettingsCommand(message, ownerId) {
  if (message?.chat?.type !== 'private' || !isOwner(message.from?.id, ownerId)) return;
  const view = buildSettingsView('home', { values: await getAllSettings() });
  await replyToPrivateMessage(message, view.html, 'settingsHome', { replyMarkup: view.replyMarkup });
}

/** Routes owner `cfg:*` callback queries for the interactive Settings menu. */
export async function handleSettingsCallback(query, ownerId) {
  const action = parseSettingsAction(query?.data);
  if (!action) {
    await answerCallbackQuery(query?.id, { text: 'Action unavailable or outdated.' });
    return;
  }

  const { chat, message_id: messageId, message_thread_id: rawThreadId } = query.message;
  const threadId = typeof rawThreadId === 'number' && rawThreadId !== 0 ? rawThreadId : undefined;

  if (action.type === 'open') {
    const view = buildSettingsView('home', { values: await getAllSettings() });
    let sent = await sendHtmlMessage(chat.id, view.html, {
      label: 'settingsOpen',
      messageThreadId: threadId,
      replyMarkup: view.replyMarkup,
    });
    if (!sent && threadId !== undefined) {
      sent = await sendHtmlMessage(chat.id, view.html, {
        label: 'settingsOpenFallback',
        replyMarkup: view.replyMarkup,
      });
    }
    await answerCallbackQuery(query.id, { text: sent ? 'Settings opened' : 'Could not open settings' });
    return;
  }

  if (action.type === 'home' || action.type === 'close') {
    const view =
      action.type === 'home'
        ? buildSettingsView('home', { values: await getAllSettings() })
        : buildSettingsView('closed', {});
    await editMessageText(chat.id, messageId, view.html, {
      replyMarkup: view.replyMarkup,
      label: action.type === 'home' ? 'settingsHomeEdit' : 'settingsClose',
    });
    await answerCallbackQuery(query.id, action.type === 'close' ? { text: 'Settings closed' } : {});
    return;
  }

  if (action.type === 'cat' || action.type === 'rst') {
    const category = getCategoryDefinition(action.categoryId);
    if (!category) {
      await answerCallbackQuery(query.id, { text: 'Unknown category.' });
      return;
    }
    const isReset = action.type === 'rst';
    const valuesPromise = isReset ? resetCategorySettings(category.id) : getAllSettings();
    await editCategoryScreen(
      chat.id,
      messageId,
      category.id,
      ownerId,
      valuesPromise,
      `${isReset ? 'settingsReset' : 'settingsCat'}:${category.id}`
    );
    await answerCallbackQuery(query.id, isReset ? { text: 'Reset to defaults' } : {});
    return;
  }

  const def = getSettingDefinition(action.key);
  const coerced = def ? coerceSettingInput(action.key, action.rawValue) : null;
  if (!def || !coerced?.ok) {
    await answerCallbackQuery(query.id, { text: 'Invalid setting option.' });
    return;
  }

  const saved = await setSetting(def.key, coerced.value);
  const editRes = await editCategoryScreen(
    chat.id,
    messageId,
    def.category,
    ownerId,
    getAllSettings(),
    `settingsSet:${def.key}`
  );
  await answerCallbackQuery(query.id, {
    text: editRes.modified ? `Saved: ${formatSettingValueLabel(def.key, saved)}` : 'Already set',
  });
}
