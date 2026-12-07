/**
 * Report-level Markdown assemblers for deleted messages, edit diffs, unarchived edits,
 * and deleted message batches, plus privacy-safe filename and `.md` button policy helpers.
 */

import {
  LABELS,
  MAX_DELETE_BATCH,
  formatTimestamp,
  getMediaTypeLabel,
  toTimestampMs,
} from '../../config.js';
import { buildMarkdownFence, normalizeLineEndings } from '../core/textUtil.js';
import { shouldUseExpandableQuote } from '../formatBlocks.js';
import { exportRichToMarkdown } from './markdown.js';

export { buildMarkdownFence };

const CLASSIC_MEDIA_TYPES = new Set([
  'photo',
  'video',
  'voice',
  'document',
  'audio',
  'animation',
  'video_note',
  'sticker',
]);

function isRichRow(record) {
  return Boolean(record && (record.mediaType === 'rich_message' || record.extra?.isRichMessage));
}

function isTextLike(record) {
  return Boolean(record && (record.mediaType === 'text' || record.mediaType === 'rich_message'));
}

function getEffectiveType(record) {
  if (!record || typeof record !== 'object') return 'other';
  return isRichRow(record) ? 'rich_message' : record.mediaType || 'other';
}

function lookupMediaIndex(mediaIndexByRowId, rowId) {
  if (!mediaIndexByRowId || rowId == null) return null;
  if (mediaIndexByRowId instanceof Map) {
    const v = mediaIndexByRowId.get(rowId);
    return typeof v === 'number' ? v : null;
  }
  if (typeof mediaIndexByRowId === 'object') {
    const v = mediaIndexByRowId[rowId] ?? mediaIndexByRowId[String(rowId)];
    return typeof v === 'number' ? v : null;
  }
  return null;
}

/**
 * Formats a `messages.extra.viaBot` object (`{ id, username, firstName }`) into a readable label.
 *
 * @param {object|null|undefined} viaBot
 * @returns {string|null}
 */
export function formatViaBot(viaBot) {
  if (!viaBot || typeof viaBot !== 'object') return null;
  const username =
    typeof viaBot.username === 'string' && viaBot.username.trim().length > 0
      ? `@${viaBot.username.trim().replace(/^@/, '')}`
      : null;
  const firstName =
    typeof viaBot.firstName === 'string' && viaBot.firstName.trim().length > 0
      ? viaBot.firstName.trim()
      : null;
  const id = typeof viaBot.id === 'number' && Number.isSafeInteger(viaBot.id) ? viaBot.id : null;

  if (firstName && username) return `${firstName} (${username})`;
  if (username) return id !== null ? `${username} [${id}]` : username;
  if (firstName) return id !== null ? `${firstName} [${id}]` : firstName;
  if (id !== null) return `Bot [${id}]`;
  return null;
}

/**
 * Builds privacy-safe ASCII filenames containing zero sender/chat names or message text.
 *
 * @param {'delete'|'edit'|'unarchived_edit'|'batch'} kind
 * @param {{ messageId?: number|string, deletedAt?: unknown }} [meta={}]
 * @returns {string}
 */
export function buildMarkdownFilename(kind, meta = {}) {
  if (kind === 'batch') {
    const ms = toTimestampMs(meta.deletedAt);
    if (ms !== null && ms > 0) {
      const d = new Date(ms);
      const pad = (n) => String(n).padStart(2, '0');
      const stamp =
        `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-` +
        `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
      return `deleted-batch-${stamp}.md`;
    }
    return 'deleted-batch-unknown.md';
  }

  const rawId = meta.messageId;
  const safeId =
    typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0
      ? String(rawId)
      : typeof rawId === 'string' && /^[1-9]\d{0,15}$/.test(rawId)
        ? rawId
        : 'unknown';

  if (kind === 'edit' || kind === 'unarchived_edit') {
    return `edited-msg-${safeId}.md`;
  }
  return `deleted-msg-${safeId}.md`;
}

/**
 * Evaluates whether a `📄 .md` inline button should be attached based on the live
 * `markdownButton` setting (`'smart' | 'always' | 'off'`).
 * Never attaches when `context.deliveredAsMarkdown === true`.
 * For archived edits under `'smart'`, checks per-side (`oldText` OR `newText`).
 *
 * @param {'smart'|'always'|'off'|string} setting
 * @param {object} [context={}]
 * @returns {boolean}
 */
export function shouldAttachMarkdownButton(setting, context = {}) {
  if (context?.deliveredAsMarkdown === true) return false;
  if (setting === 'off') return false;
  if (setting === 'always') return true;

  if (context?.kind === 'batch') {
    return (Number(context.claimedCount) || 0) >= 2;
  }
  if (context?.isRichMessage === true) return true;
  if (context?.kind === 'edit') {
    return (
      shouldUseExpandableQuote(context.oldText ?? '') ||
      shouldUseExpandableQuote(context.newText ?? '')
    );
  }
  return shouldUseExpandableQuote(context?.text ?? '');
}

/**
 * Converts a Bot API `RichMessage` (`rawRich`) into lossless Markdown string.
 *
 * @param {object|null|undefined} rawRich
 * @returns {string}
 */
export function richMessageToMarkdown(rawRich) {
  return exportRichToMarkdown(rawRich, { headingLevel: 3 }).output;
}

function renderRecordBodyMarkdown(record, rawRich, mediaIndex = null) {
  if (rawRich && typeof rawRich === 'object' && Array.isArray(rawRich.blocks)) {
    const { output } = exportRichToMarkdown(rawRich, { headingLevel: 3 });
    if (output.length > 0) return output;
  }

  if (isTextLike(record)) {
    const txt = typeof record.text === 'string' ? normalizeLineEndings(record.text) : '';
    return txt.length > 0 ? txt : `*${LABELS.emptyText}*`;
  }

  if (CLASSIC_MEDIA_TYPES.has(record?.mediaType)) {
    const label = getMediaTypeLabel(record.mediaType);
    const idxPart = typeof mediaIndex === 'number' ? ` #${mediaIndex}` : '';
    const unavail = !record.fileId ? ' — unavailable' : '';
    const docName =
      record.mediaType === 'document' &&
      typeof record.fileName === 'string' &&
      record.fileName.trim()
        ? `: ${record.fileName.trim()}`
        : '';
    const albumTag = record.mediaGroupId ? ' (album)' : '';
    const tag = `[${label}${idxPart}${docName}${unavail}]${albumTag}`;
    const cap = typeof record.caption === 'string' ? normalizeLineEndings(record.caption) : '';
    return cap.length > 0 ? `${tag}\n\n${cap}` : tag;
  }

  if (record?.mediaType === 'view_once_placeholder') {
    const cap = typeof record.caption === 'string' ? normalizeLineEndings(record.caption) : '';
    return cap.length > 0
      ? `${LABELS.viewOnceUnavailable}\n\n${cap}`
      : LABELS.viewOnceUnavailable;
  }

  const other = [record?.extra?.summary, record?.caption].filter(Boolean).join('\n\n');
  return other.length > 0 ? normalizeLineEndings(other) : LABELS.otherContent;
}

function buildMetaList(entries) {
  return entries
    .filter(([, value]) => value !== null && value !== undefined && String(value).length > 0)
    .map(([key, value]) => `- **${key}:** ${value}`)
    .join('\n');
}

/**
 * Formats a complete Markdown document for a single deleted message.
 *
 * @param {{ row: object, rawRich?: object|null, chatLabel?: string, deletedAt?: unknown }} params
 * @returns {string}
 */
export function formatSingleDeleteMarkdown({ row, rawRich = null, chatLabel, deletedAt }) {
  const safeChat =
    chatLabel || row?.senderName || (row?.chatId != null ? `Chat ${row.chatId}` : 'Unknown');
  const sender = row?.senderName || safeChat;
  const viaBot = formatViaBot(row?.extra?.viaBot);
  const metaBlock = buildMetaList([
    ['Sender', sender],
    ['Chat', safeChat],
    ['Message ID', row?.messageId != null ? `\`${row.messageId}\`` : 'Unknown'],
    ['Type', getMediaTypeLabel(getEffectiveType(row))],
    ['Sent', formatTimestamp(row?.createdAt)],
    ['Deleted', formatTimestamp(deletedAt ?? row?.notifiedDeleteAt)],
    ['Forwarded From', row?.extra?.forwardOrigin || null],
    ['Via Bot', viaBot],
  ]);

  const body = renderRecordBodyMarkdown(row, rawRich);
  return `# Message Deleted\n\n${metaBlock}\n\n---\n\n${body}\n`;
}

/**
 * Formats a complete Markdown document for an archived message edit diff.
 *
 * @param {object} params
 * @returns {string}
 */
export function formatEditDiffMarkdown({
  row,
  before,
  after,
  oldRawRich = null,
  newRawRich = null,
  chatLabel,
  editedAt,
  mediaSummary = null,
  revisionNumber = null,
}) {
  const safeChat =
    chatLabel || row?.senderName || (row?.chatId != null ? `Chat ${row.chatId}` : 'Unknown');
  const sender = row?.senderName || safeChat;
  const oldType = getEffectiveType(before);
  const newType = getEffectiveType(after);
  const typeLabel =
    oldType !== newType
      ? `${getMediaTypeLabel(oldType)} → ${getMediaTypeLabel(newType)}`
      : getMediaTypeLabel(newType);
  const forwardOrigin = after?.extra?.forwardOrigin || before?.extra?.forwardOrigin || null;
  const viaBot = formatViaBot(after?.extra?.viaBot || before?.extra?.viaBot);

  const metaBlock = buildMetaList([
    ['Sender', sender],
    ['Chat', safeChat],
    ['Message ID', row?.messageId != null ? `\`${row.messageId}\`` : 'Unknown'],
    ['Type', typeLabel],
    [
      'Revision',
      typeof revisionNumber === 'number' && revisionNumber > 0 ? `#${revisionNumber}` : null,
    ],
    ['Edited', formatTimestamp(editedAt)],
    ['Forwarded From', forwardOrigin],
    ['Via Bot', viaBot],
    ['Media Changes', mediaSummary || null],
  ]);

  const prevBody = renderRecordBodyMarkdown(before, oldRawRich);
  const nextBody = renderRecordBodyMarkdown(after, newRawRich);
  return `# Message Edited\n\n${metaBlock}\n\n---\n\n## Previous\n\n${prevBody}\n\n## New\n\n${nextBody}\n`;
}

/**
 * Formats a complete Markdown document for an edit to a previously unarchived message.
 *
 * @param {object} params
 * @returns {string}
 */
export function formatUnarchivedEditMarkdown({
  row,
  version = null,
  rawRich = null,
  chatLabel,
  editedAt,
}) {
  const target = version && typeof version === 'object' ? version : row;
  const safeChat =
    chatLabel || row?.senderName || (row?.chatId != null ? `Chat ${row.chatId}` : 'Unknown');
  const sender = row?.senderName || safeChat;
  const viaBot = formatViaBot(target?.extra?.viaBot);

  const metaBlock = buildMetaList([
    ['Sender', sender],
    ['Chat', safeChat],
    ['Message ID', row?.messageId != null ? `\`${row.messageId}\`` : 'Unknown'],
    ['Type', getMediaTypeLabel(getEffectiveType(target))],
    ['Edited', formatTimestamp(editedAt)],
    ['Forwarded From', target?.extra?.forwardOrigin || null],
    ['Via Bot', viaBot],
  ]);

  const body = renderRecordBodyMarkdown(target, rawRich);
  return `# Message Edited (Previous Version Not Archived)\n\n${metaBlock}\n\n---\n\n## Current Version\n\n${body}\n`;
}

/**
 * Formats a complete Markdown document for a batch of deleted messages (up to 100)
 * in chronological `messageId` order.
 *
 * @param {object} params
 * @returns {string}
 */
export function formatBatchDeleteMarkdown({
  rows,
  richDataByMsgId = null,
  chatLabel,
  deletedAt,
  unarchivedIds = [],
  overflowCount = 0,
  mediaIndexByRowId = null,
  prunedCount = 0,
}) {
  const sorted = Array.isArray(rows)
    ? [...rows].sort((a, b) => (a?.messageId ?? 0) - (b?.messageId ?? 0))
    : [];
  const safeChat =
    chatLabel ||
    sorted[0]?.senderName ||
    (sorted[0]?.chatId != null ? `Chat ${sorted[0].chatId}` : 'Unknown');

  let textCount = 0;
  let richCount = 0;
  let mediaCount = 0;
  let otherCount = 0;
  const senders = new Set();

  for (const row of sorted) {
    if (row?.senderName) senders.add(row.senderName);
    if (isRichRow(row)) richCount += 1;
    else if (row?.mediaType === 'text') textCount += 1;
    else if (CLASSIC_MEDIA_TYPES.has(row?.mediaType)) mediaCount += 1;
    else otherCount += 1;
  }

  const safeUnarchived = Array.isArray(unarchivedIds)
    ? [...new Set(unarchivedIds.filter((id) => typeof id === 'number'))].sort((a, b) => a - b)
    : [];
  const safeOverflow =
    typeof overflowCount === 'number' && overflowCount > 0 ? Math.floor(overflowCount) : 0;
  const safePruned =
    typeof prunedCount === 'number' && prunedCount > 0 ? Math.floor(prunedCount) : 0;

  const summaryParts = [`${sorted.length} exported`];
  if (textCount > 0) summaryParts.push(`${textCount} text`);
  if (richCount > 0) summaryParts.push(`${richCount} rich`);
  if (mediaCount > 0) summaryParts.push(`${mediaCount} media`);
  if (otherCount > 0) summaryParts.push(`${otherCount} other`);
  if (safeUnarchived.length > 0) summaryParts.push(`${safeUnarchived.length} unarchived`);
  if (safeOverflow > 0) summaryParts.push(`${safeOverflow} skipped`);

  const idRange =
    sorted.length === 0
      ? 'None'
      : sorted[0].messageId === sorted[sorted.length - 1].messageId
        ? `#${sorted[0].messageId}`
        : `#${sorted[0].messageId}–#${sorted[sorted.length - 1].messageId}`;

  const metaBlock = buildMetaList([
    ['Chat', safeChat],
    [
      'Sender',
      senders.size === 1
        ? [...senders][0]
        : senders.size > 1
          ? `${senders.size} senders`
          : safeChat,
    ],
    ['Deleted', formatTimestamp(deletedAt)],
    ['Summary', summaryParts.join(' • ')],
    ['Message Range', idRange],
  ]);

  const sections = [`# Messages Deleted (${sorted.length})\n\n${metaBlock}`];

  for (const row of sorted) {
    const richEntry = richDataByMsgId instanceof Map ? richDataByMsgId.get(row.messageId) : null;
    const rawRich = richEntry?.rawRich ?? null;
    const mediaIdx = lookupMediaIndex(mediaIndexByRowId, row.id);
    const viaBot = formatViaBot(row?.extra?.viaBot);
    const entryMeta = buildMetaList([
      ['Sender', senders.size > 1 ? row.senderName || safeChat : null],
      ['Type', getMediaTypeLabel(getEffectiveType(row))],
      ['Forwarded From', row?.extra?.forwardOrigin || null],
      ['Via Bot', viaBot],
    ]);
    const body = renderRecordBodyMarkdown(row, rawRich, mediaIdx);
    const heading = `## #${row.messageId ?? '?'} — ${formatTimestamp(row.createdAt)}`;
    sections.push(entryMeta ? `${heading}\n\n${entryMeta}\n\n${body}` : `${heading}\n\n${body}`);
  }

  const footerNotes = [];
  if (safeUnarchived.length > 0) {
    const idsText = safeUnarchived.map((id) => `#${id}`).join(', ');
    footerNotes.push(`- **Unarchived deleted messages (${safeUnarchived.length}):** ${idsText}`);
  }
  if (safeOverflow > 0) {
    footerNotes.push(
      `- **Batch limit overflow:** ${safeOverflow} additional deleted message${safeOverflow === 1 ? '' : 's'} skipped (limit: ${MAX_DELETE_BATCH} per update).`
    );
  }
  if (safePruned > 0) {
    footerNotes.push(
      `- **Retention notice:** ${safePruned} message${safePruned === 1 ? '' : 's'} from this batch had already been pruned by retention.`
    );
  }
  if (footerNotes.length > 0) {
    sections.push(`## Notes\n\n${footerNotes.join('\n')}`);
  }

  return `${sections.join('\n\n---\n\n')}\n`;
}
