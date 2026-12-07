import { findMessageByRowId, findMessagesByRowIds } from '../db/messageRepo.js';
import {
  deleteReportExport,
  findReportExport,
  isReportExportExpired,
} from '../db/reportExportRepo.js';
import { findRichMessageData, findRichMessageDataByIds } from '../db/richDataRepo.js';
import { findTopicByPeerId } from '../db/topicRepo.js';
import { isRichMessageRow } from '../media/predicates.js';
import {
  buildMarkdownFilename,
  formatBatchDeleteMarkdown,
  formatEditDiffMarkdown,
  formatSingleDeleteMarkdown,
  formatUnarchivedEditMarkdown,
} from '../rich/export/reportMarkdown.js';
import { isDeletedTopicError } from './client.js';
import {
  answerCallbackQuery,
  editMessageReplyMarkup,
  extractValidTopicThreadId,
  patchInlineKeyboardByPrefix,
} from './interactiveClient.js';
import { MARKDOWN_CALLBACK_PREFIX, sendMarkdownDocument } from './markdownUpload.js';

export { MARKDOWN_CALLBACK_PREFIX };

const SINGLE_DELETE_RE = /^md:d:([1-9]\d{0,15})$/;
const UNARCHIVED_EDIT_RE = /^md:u:([1-9]\d{0,15})$/;
const ARCHIVED_EDIT_RE = /^md:e:([1-9]\d{0,15}):(0|[1-9]\d{0,6})$/;
const BATCH_EXPORT_RE = /^md:b:([A-Za-z0-9_-]{1,20})$/;
const RICH_EXPORT_RE = /^md:r:([A-Za-z0-9_-]{1,20})$/;

const inFlightExportKeys = new Set();

function toSafePositiveInt(raw) {
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function toSafeNonNegInt(raw) {
  const num = Number(raw);
  return Number.isSafeInteger(num) && num >= 0 ? num : null;
}

/**
 * Strictly parses an `md:*` callback_data string into a typed action descriptor, or `null`.
 *
 * @param {unknown} data
 * @returns {object|null}
 */
export function parseMarkdownCallbackData(data) {
  if (typeof data !== 'string' || !data.startsWith(MARKDOWN_CALLBACK_PREFIX)) return null;

  let m = data.match(SINGLE_DELETE_RE);
  if (m) {
    const rowId = toSafePositiveInt(m[1]);
    return rowId ? { kind: 'delete', rowId } : null;
  }

  m = data.match(UNARCHIVED_EDIT_RE);
  if (m) {
    const rowId = toSafePositiveInt(m[1]);
    return rowId ? { kind: 'unarchived_edit', rowId } : null;
  }

  m = data.match(ARCHIVED_EDIT_RE);
  if (m) {
    const rowId = toSafePositiveInt(m[1]);
    const revIdx = toSafeNonNegInt(m[2]);
    return rowId !== null && revIdx !== null ? { kind: 'edit', rowId, revIdx } : null;
  }

  m = data.match(BATCH_EXPORT_RE);
  if (m) return { kind: 'batch', exportId: m[1] };

  m = data.match(RICH_EXPORT_RE);
  if (m) return { kind: 'rich_export', exportId: m[1] };

  return null;
}

function parseEditHistory(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

async function resolveChatLabel(row) {
  if (row && typeof row.chatId === 'number' && Number.isSafeInteger(row.chatId)) {
    try {
      const topic = await findTopicByPeerId(row.chatId);
      if (typeof topic?.name === 'string') {
        const cleaned = topic.name.replace(/^👤\s*/, '').trim();
        if (cleaned.length > 0) return cleaned;
      }
    } catch {
      // Fall back safely below if topic lookup fails.
    }
  }
  if (typeof row?.senderName === 'string' && row.senderName.trim().length > 0) {
    return row.senderName.trim();
  }
  return row?.chatId != null ? `Chat ${row.chatId}` : 'Unknown';
}

async function loadRichDataForBatchRows(rows) {
  const byConn = new Map();
  for (const row of rows) {
    if (!isRichMessageRow(row) || !row.businessConnectionId) continue;
    const key = `${row.businessConnectionId}\x00${row.chatId}`;
    if (!byConn.has(key)) {
      byConn.set(key, { connId: row.businessConnectionId, chatId: row.chatId, ids: [] });
    }
    byConn.get(key).ids.push(row.messageId);
  }

  const combined = new Map();
  for (const { connId, chatId, ids } of byConn.values()) {
    const found = await findRichMessageDataByIds(connId, chatId, ids);
    for (const [msgId, data] of found.entries()) {
      combined.set(msgId, data);
    }
  }
  return combined;
}

async function resolveExportDocument(action) {
  if (action.kind === 'delete') {
    const row = await findMessageByRowId(action.rowId);
    if (!row || row.isIncoming !== true) {
      return { ok: false, expiredText: 'This message export has expired.' };
    }
    const [chatLabel, richData] = await Promise.all([
      resolveChatLabel(row),
      isRichMessageRow(row)
        ? findRichMessageData(row.businessConnectionId, row.chatId, row.messageId)
        : Promise.resolve(null),
    ]);
    return {
      ok: true,
      content: formatSingleDeleteMarkdown({
        row,
        rawRich: richData?.rawRich ?? null,
        chatLabel,
        deletedAt: row.notifiedDeleteAt,
      }),
      filename: buildMarkdownFilename('delete', { messageId: row.messageId }),
      caption: `📄 Deleted message #${row.messageId} (.md export)`,
    };
  }

  if (action.kind === 'unarchived_edit') {
    const row = await findMessageByRowId(action.rowId);
    if (!row || row.isIncoming !== true) {
      return { ok: false, expiredText: 'This edit export has expired.' };
    }
    const history = parseEditHistory(row.editHistory);
    // Safeguard 1: when read after subsequent edits, history[0] is the initial unarchived-edit
    // snapshot; its editDate (NOT history[0].editedAt, which is Edit 2's timestamp) is accurate.
    const hasLaterEdits = history.length > 0;
    const version = hasLaterEdits ? history[0] : row;
    const editedAt = hasLaterEdits
      ? (version?.editDate ?? row.createdAt)
      : (row.editDate ?? row.createdAt);

    const [chatLabel, richData] = await Promise.all([
      resolveChatLabel(row),
      !hasLaterEdits && isRichMessageRow(version)
        ? findRichMessageData(row.businessConnectionId, row.chatId, row.messageId)
        : Promise.resolve(null),
    ]);
    return {
      ok: true,
      content: formatUnarchivedEditMarkdown({
        row,
        version,
        rawRich: richData?.rawRich ?? null,
        chatLabel,
        editedAt,
      }),
      filename: buildMarkdownFilename('unarchived_edit', { messageId: row.messageId }),
      caption: `📄 Edited message #${row.messageId} (.md export)`,
    };
  }

  if (action.kind === 'edit') {
    const row = await findMessageByRowId(action.rowId);
    if (!row || row.isIncoming !== true) {
      return { ok: false, expiredText: 'This edit export has expired.' };
    }
    const history = parseEditHistory(row.editHistory);
    if (action.revIdx >= history.length) {
      return { ok: false, expiredText: 'This edit export has expired.' };
    }
    const before = history[action.revIdx];
    const isLatestRevision = action.revIdx === history.length - 1;
    const after = isLatestRevision ? row : history[action.revIdx + 1];
    // Safeguard 1: use history[revIdx].editedAt (NOT row.editDate, which later edits overwrite).
    const editedAt = before?.editedAt ?? null;
    const [chatLabel, newRichData] = await Promise.all([
      resolveChatLabel(row),
      isLatestRevision && isRichMessageRow(after)
        ? findRichMessageData(row.businessConnectionId, row.chatId, row.messageId)
        : Promise.resolve(null),
    ]);
    return {
      ok: true,
      content: formatEditDiffMarkdown({
        row,
        before,
        after,
        oldRawRich: null,
        newRawRich: newRichData?.rawRich ?? null,
        chatLabel,
        editedAt,
        revisionNumber: action.revIdx + 1,
      }),
      filename: buildMarkdownFilename('edit', { messageId: row.messageId }),
      caption: `📄 Edited message #${row.messageId} rev #${action.revIdx + 1} (.md export)`,
    };
  }

  if (action.kind === 'batch') {
    const exportRow = await findReportExport(action.exportId);
    if (!exportRow || isReportExportExpired(exportRow)) {
      if (exportRow) await deleteReportExport(action.exportId);
      return { ok: false, expiredText: 'This batch export has expired.' };
    }
    if (exportRow.kind !== 'batch_delete' || !Array.isArray(exportRow.payload?.rowIds)) {
      return { ok: false, preserveRow: true, expiredText: 'Export data is invalid.' };
    }

    const requestedIds = [
      ...new Set(exportRow.payload.rowIds.filter((id) => Number.isSafeInteger(id) && id > 0)),
    ];
    const allFound = await findMessagesByRowIds(requestedIds);
    const rows = allFound.filter(
      (r) => r.chatId === exportRow.peerChatId && r.isIncoming === true
    );
    if (rows.length === 0) {
      await deleteReportExport(action.exportId);
      return { ok: false, expiredText: 'Archived messages for this export have expired.' };
    }

    const richDataByMsgId = await loadRichDataForBatchRows(rows);
    const chatLabel =
      typeof exportRow.payload.chatLabel === 'string' && exportRow.payload.chatLabel.trim()
        ? exportRow.payload.chatLabel.trim()
        : await resolveChatLabel(rows[0]);
    const deletedAt = exportRow.payload.deletedAt ?? exportRow.createdAt;
    const prunedCount = Math.max(0, requestedIds.length - rows.length);

    return {
      ok: true,
      content: formatBatchDeleteMarkdown({
        rows,
        richDataByMsgId,
        chatLabel,
        deletedAt,
        unarchivedIds: exportRow.payload.unarchivedIds ?? [],
        overflowCount: exportRow.payload.overflowCount ?? 0,
        mediaIndexByRowId: exportRow.payload.mediaIndexByRowId ?? null,
        prunedCount,
      }),
      filename: buildMarkdownFilename('batch', { deletedAt }),
      caption: `📄 Deleted batch (${rows.length} messages, .md export)`,
    };
  }

  if (action.kind === 'rich_export') {
    const exportRow = await findReportExport(action.exportId);
    if (!exportRow || isReportExportExpired(exportRow)) {
      if (exportRow) await deleteReportExport(action.exportId);
      return { ok: false, expiredText: 'This export has expired.' };
    }
    const payload = exportRow.payload;
    if (!payload || !Number.isSafeInteger(payload.rowId)) {
      return { ok: false, preserveRow: true, expiredText: 'Export data is invalid.' };
    }

    const row = await findMessageByRowId(payload.rowId);
    if (!row || row.isIncoming !== true || row.chatId !== exportRow.peerChatId) {
      await deleteReportExport(action.exportId);
      return { ok: false, expiredText: 'Archived message for this export has expired.' };
    }
    const chatLabel =
      typeof payload.chatLabel === 'string' && payload.chatLabel.trim()
        ? payload.chatLabel.trim()
        : await resolveChatLabel(row);

    if (exportRow.kind === 'rich_unarchived_edit') {
      const history = parseEditHistory(row.editHistory);
      const hasLaterEdits = history.length > 0;
      const version = hasLaterEdits ? history[0] : row;
      const editedAt =
        payload.editedAt ??
        (hasLaterEdits ? (version?.editDate ?? row.createdAt) : (row.editDate ?? row.createdAt));
      return {
        ok: true,
        content: formatUnarchivedEditMarkdown({
          row,
          version,
          rawRich: payload.rawRich ?? null,
          chatLabel,
          editedAt,
        }),
        filename: buildMarkdownFilename('unarchived_edit', { messageId: row.messageId }),
        caption: `📄 Edited Rich message #${row.messageId} (.md export)`,
      };
    }

    if (exportRow.kind === 'rich_edit') {
      const history = parseEditHistory(row.editHistory);
      const revIdx = toSafeNonNegInt(payload.revIdx);
      if (revIdx === null || revIdx >= history.length) {
        await deleteReportExport(action.exportId);
        return { ok: false, expiredText: 'This edit export has expired.' };
      }
      const before = history[revIdx];
      const after = revIdx === history.length - 1 ? row : history[revIdx + 1];
      const editedAt = before?.editedAt ?? payload.editedAt ?? null;
      return {
        ok: true,
        content: formatEditDiffMarkdown({
          row,
          before,
          after,
          oldRawRich: payload.oldRawRich ?? null,
          newRawRich: payload.newRawRich ?? null,
          chatLabel,
          editedAt,
          mediaSummary: payload.mediaSummary ?? null,
          revisionNumber: revIdx + 1,
        }),
        filename: buildMarkdownFilename('edit', { messageId: row.messageId }),
        caption: `📄 Edited Rich message #${row.messageId} rev #${revIdx + 1} (.md export)`,
      };
    }

    return { ok: false, preserveRow: true, expiredText: 'Export data is invalid.' };
  }

  return { ok: false, expiredText: 'Export button is invalid or outdated.' };
}

/**
 * Handles `md:*` inline export callbacks with strict validation, double-tap protection,
 * early `answerCallbackQuery` after DB validation, prefix-safe expired button clearing,
 * and one-shot `400 message thread not found` main-chat retry.
 *
 * @param {object} query
 * @param {number} _ownerId
 * @param {{ markAnswered?: () => void }} [routeCtx={}]
 * @returns {Promise<void>}
 */
export async function handleMarkdownCallback(query, _ownerId, routeCtx = {}) {
  const answerOnce = async (opts) => {
    routeCtx?.markAnswered?.();
    await answerCallbackQuery(query?.id, opts);
  };

  const data = typeof query?.data === 'string' ? query.data : '';
  const action = parseMarkdownCallbackData(data);
  if (!action) {
    console.warn('[mdExport] Invalid callback_data format', { length: data.length });
    await answerOnce({ text: 'Export button is invalid or outdated.' });
    return;
  }

  if (inFlightExportKeys.has(data)) {
    await answerOnce({ text: 'Generating Markdown file...' });
    return;
  }

  inFlightExportKeys.add(data);
  try {
    const msg = query.message;
    const chatId = msg.chat.id;
    const messageId = msg.message_id;

    const resolved = await resolveExportDocument(action);
    if (!resolved.ok) {
      if (!resolved.preserveRow) {
        const patched = patchInlineKeyboardByPrefix(
          msg.reply_markup,
          MARKDOWN_CALLBACK_PREFIX,
          null
        );
        await editMessageReplyMarkup(chatId, messageId, patched, {
          label: 'mdExportExpiredClear',
        });
      }
      await answerOnce({ text: resolved.expiredText || 'This export has expired.' });
      return;
    }

    // Acknowledge early right after record validation passes (before uploading bytes).
    await answerOnce({ text: 'Uploading Markdown file...' });

    const threadId = extractValidTopicThreadId(msg);
    try {
      await sendMarkdownDocument(chatId, resolved.content, resolved.filename, {
        caption: resolved.caption,
        messageThreadId: threadId,
        replyToMessageId: messageId,
        disableNotification: true,
        rethrowTopicError: threadId !== undefined,
        label: 'mdExportUpload',
      });
    } catch (err) {
      if (threadId === undefined || !isDeletedTopicError(err)) throw err;
      console.warn('[mdExport] Topic thread rejected; retrying in main chat', {
        kind: action.kind,
        threadId,
        code: err?.code ?? null,
      });
      await sendMarkdownDocument(chatId, resolved.content, resolved.filename, {
        caption: resolved.caption,
        messageThreadId: undefined,
        replyToMessageId: messageId,
        disableNotification: true,
        rethrowTopicError: false,
        label: 'mdExportUploadMainFallback',
      });
    }
  } finally {
    inFlightExportKeys.delete(data);
  }
}
