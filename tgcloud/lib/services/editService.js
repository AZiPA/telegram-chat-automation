import { isOwner } from '../config.js';
import { getActiveOwnerConnection } from '../db/connectionRepo.js';
import {
  applyMessageEdit,
  findMessage,
  insertMessage,
  touchMessageEditDate,
} from '../db/messageRepo.js';
import { createReportExport, deleteReportExport } from '../db/reportExportRepo.js';
import { findRichMessageData, upsertRichMessageData } from '../db/richDataRepo.js';
import { deliverEditDiffReport, deliverUnarchivedEditReport } from '../delivery/editReport.js';
import { buildMarkdownButtonMarkup } from '../delivery/markdownUpload.js';
import { buildMessageRecord, extractMessageContent } from '../media/extractor.js';
import { formatSenderRaw } from '../media/formatting.js';
import { isRichMessageRow, isTextLikeRow } from '../media/predicates.js';
import { isMeaningfulEdit } from '../media/textEdit.js';
import {
  buildMarkdownFilename,
  formatEditDiffMarkdown,
  formatUnarchivedEditMarkdown,
  shouldAttachMarkdownButton,
} from '../rich/export/reportMarkdown.js';
import { computeContentFingerprint } from '../rich/project/fingerprint.js';
import { diffRichMediaItems, formatRichMediaDiffSummary } from '../rich/project/media.js';
import { getSetting, isRichTextReportsEnabled } from '../settings/service.js';

function buildEditSnapshot(storedRow, editedAt) {
  return {
    editedAt: editedAt.toISOString(),
    editDate: storedRow.editDate ?? null,
    mediaType: storedRow.mediaType,
    text: storedRow.text ?? null,
    caption: storedRow.caption ?? null,
    entities: storedRow.entities ?? null,
    captionEntities: storedRow.captionEntities ?? null,
    fileId: storedRow.fileId ?? null,
    fileUniqueId: storedRow.fileUniqueId ?? null,
    fileSize: storedRow.fileSize ?? null,
    fileName: storedRow.fileName ?? null,
    mimeType: storedRow.mimeType ?? null,
    extra: storedRow.extra ?? null,
  };
}

function buildEditUpdateFields(storedRow, newContent, senderRaw, editedAt, editDate) {
  return {
    senderName: senderRaw,
    mediaGroupId: newContent.mediaGroupId,
    mediaType: newContent.mediaType,
    text: newContent.text,
    caption: newContent.caption,
    entities: newContent.entities,
    captionEntities: newContent.captionEntities,
    fileId: newContent.fileId,
    fileUniqueId: newContent.fileUniqueId,
    fileSize: newContent.fileSize,
    fileName: newContent.fileName,
    mimeType: newContent.mimeType,
    extra: newContent.extra,
    editDate,
    editHistory: [...(storedRow.editHistory ?? []), buildEditSnapshot(storedRow, editedAt)],
  };
}

function buildEditPeer(message) {
  return {
    id: message.chat.id,
    first_name: message.chat.first_name ?? message.from?.first_name,
    last_name: message.chat.last_name ?? message.from?.last_name,
    username: message.chat.username ?? message.from?.username,
    title: message.chat.title,
  };
}

async function persistRichPayload(connectionId, chatId, messageId, richPayload, createdAt) {
  if (!richPayload) return;
  await upsertRichMessageData({
    connectionId,
    chatId,
    messageId,
    schemaVer: richPayload.schemaVer,
    rawRich: richPayload.rawRich,
    mediaFingerprint: richPayload.mediaFingerprint,
    contentFingerprint: richPayload.contentFingerprint,
    stats: richPayload.stats,
    createdAt,
  });
}

async function resolveRichMediaSettings(needed) {
  if (!needed) return {};
  const [richMediaMode, mediaChunkBudget] = await Promise.all([
    getSetting('richIncomingMedia'),
    getSetting('mediaChunkBudget'),
  ]);
  return { richMediaMode, mediaChunkBudget };
}

async function safeDeleteExport(exportId) {
  if (!exportId) return;
  try {
    await deleteReportExport(exportId);
  } catch (err) {
    console.warn('[editService] Failed to clean up orphan report_exports row:', {
      exportId,
      error: err?.message ?? String(err),
    });
  }
}

/** Processes `edited_business_message`, recording history and sending silent diff reports. */
export async function handleEditedBusinessMessage(message) {
  const conn = await getActiveOwnerConnection(message.business_connection_id);
  if (!conn) return;
  if (isOwner(message.from?.id, conn.ownerUserId)) return;

  const newContent = extractMessageContent(message);
  const senderRaw = formatSenderRaw(message.from, message.chat);
  const chatRaw = formatSenderRaw(null, message.chat);
  const peer = buildEditPeer(message);
  const hasNumericEditDate = typeof message.edit_date === 'number';
  const editedAt = hasNumericEditDate ? new Date(message.edit_date * 1000) : new Date();

  let storedRow = await findMessage(conn.connectionId, message.chat.id, message.message_id);

  if (!storedRow) {
    const createdAt = typeof message.date === 'number' ? new Date(message.date * 1000) : new Date();
    const record = buildMessageRecord({
      connectionId: conn.connectionId,
      chatId: message.chat.id,
      senderId: message.from?.id ?? message.chat.id,
      senderName: senderRaw,
      isIncoming: true,
      messageId: message.message_id,
      content: newContent,
      editDate: hasNumericEditDate ? message.edit_date : null,
      createdAt,
    });

    const inserted = await insertMessage(record);
    if (inserted) {
      await persistRichPayload(
        conn.connectionId,
        message.chat.id,
        message.message_id,
        newContent.richPayload,
        createdAt
      );
      const richMediaItems = newContent.richPayload?.mediaItems ?? [];
      const isTextLike = isTextLikeRow(inserted);
      const isRich = isRichMessageRow(inserted);
      const [useRichTextReports, markdownFallback, markdownButton, mediaSettings] =
        await Promise.all([
          isTextLike ? isRichTextReportsEnabled() : Promise.resolve(false),
          isTextLike ? getSetting('markdownFallback') : Promise.resolve(false),
          isTextLike ? getSetting('markdownButton') : Promise.resolve('off'),
          resolveRichMediaSettings(richMediaItems.length > 0),
        ]);

      let exportRow = null;
      let mdMarkup;
      if (
        isTextLike &&
        shouldAttachMarkdownButton(markdownButton, {
          kind: 'unarchived_edit',
          isRichMessage: isRich,
          text: inserted.text,
        })
      ) {
        if (isRich && newContent.richPayload?.rawRich) {
          exportRow = await createReportExport({
            kind: 'rich_unarchived_edit',
            peerChatId: inserted.chatId,
            payload: {
              rowId: inserted.id,
              chatLabel: chatRaw,
              editedAt: editedAt.toISOString(),
              rawRich: newContent.richPayload.rawRich,
            },
          });
          mdMarkup = buildMarkdownButtonMarkup(`md:r:${exportRow.id}`);
        } else {
          mdMarkup = buildMarkdownButtonMarkup(`md:u:${inserted.id}`);
        }
      }

      const mdFilename = buildMarkdownFilename('unarchived_edit', { messageId: inserted.messageId });
      const reportOpts = {
        peer,
        ...(isTextLike
          ? {
              useRichTextReports,
              markdownFallback: Boolean(markdownFallback),
              mdMarkup,
              partFallbackFilename: mdFilename,
              buildMarkdownPayload: () => ({
                content: formatUnarchivedEditMarkdown({
                  row: inserted,
                  rawRich: newContent.richPayload?.rawRich ?? null,
                  chatLabel: chatRaw,
                  editedAt,
                }),
                filename: mdFilename,
                caption: `📄 Edited message #${inserted.messageId}`,
              }),
            }
          : {}),
        ...(richMediaItems.length > 0 ? { richMediaItems, ...mediaSettings } : {}),
      };

      let res;
      try {
        res = await deliverUnarchivedEditReport(
          conn.ownerChatId,
          inserted,
          senderRaw,
          chatRaw,
          editedAt,
          reportOpts
        );
      } catch (err) {
        await safeDeleteExport(exportRow?.id);
        throw err;
      }
      if (exportRow && (!res?.ok || res?.deliveredAsMarkdown)) {
        await safeDeleteExport(exportRow.id);
      }
      return;
    }

    storedRow = await findMessage(conn.connectionId, message.chat.id, message.message_id);
    if (!storedRow) return;
  }

  if (hasNumericEditDate && storedRow.editDate === message.edit_date) return;

  let oldRichData = null;
  const isRichPair = isRichMessageRow(storedRow) || isRichMessageRow(newContent);
  let meaningful = isMeaningfulEdit(storedRow, newContent);
  if (
    !meaningful &&
    isRichMessageRow(storedRow) &&
    isRichMessageRow(newContent) &&
    !storedRow.extra?.contentFingerprint &&
    newContent.richPayload?.contentFingerprint
  ) {
    oldRichData = await findRichMessageData(conn.connectionId, message.chat.id, message.message_id);
    if (oldRichData?.rawRich && Array.isArray(oldRichData.rawRich.blocks)) {
      const oldContentFp = computeContentFingerprint(oldRichData.rawRich);
      if (oldContentFp && oldContentFp !== newContent.richPayload.contentFingerprint) {
        meaningful = true;
      }
    }
  }

  if (!meaningful) {
    if (hasNumericEditDate) await touchMessageEditDate(storedRow.id, message.edit_date);
    return;
  }

  let richMediaDiff = null;
  if (isRichPair) {
    if (!oldRichData) {
      oldRichData = await findRichMessageData(conn.connectionId, message.chat.id, message.message_id);
    }
    richMediaDiff = diffRichMediaItems(
      oldRichData?.mediaItems ?? [],
      newContent.richPayload?.mediaItems ?? []
    );
  }
  const oldRawRich = oldRichData?.rawRich ?? null;
  const newRawRich = newContent.richPayload?.rawRich ?? null;
  const revIdx = Array.isArray(storedRow.editHistory) ? storedRow.editHistory.length : 0;

  const nextEditDate = hasNumericEditDate ? message.edit_date : storedRow.editDate ?? null;
  const updateFields = buildEditUpdateFields(storedRow, newContent, senderRaw, editedAt, nextEditDate);
  const applied = await applyMessageEdit(storedRow.id, storedRow.editDate, updateFields, hasNumericEditDate);
  if (!applied) return;

  await persistRichPayload(
    conn.connectionId,
    message.chat.id,
    message.message_id,
    newContent.richPayload,
    storedRow.createdAt ?? editedAt
  );

  const isTextLikePair = isTextLikeRow(storedRow) && isTextLikeRow(newContent);
  const [useRichTextReports, markdownFallback, markdownButton, mediaSettings] = await Promise.all([
    isTextLikePair ? isRichTextReportsEnabled() : Promise.resolve(false),
    getSetting('markdownFallback'),
    getSetting('markdownButton'),
    resolveRichMediaSettings(Boolean(richMediaDiff?.changed)),
  ]);

  const oldRawText = isTextLikeRow(storedRow) ? storedRow.text : storedRow.caption;
  const newRawText = isTextLikeRow(newContent) ? newContent.text : newContent.caption;
  const mediaSummary = formatRichMediaDiffSummary(richMediaDiff);

  let exportRow = null;
  let mdMarkup;
  if (
    shouldAttachMarkdownButton(markdownButton, {
      kind: 'edit',
      isRichMessage: isRichPair,
      oldText: oldRawText,
      newText: newRawText,
    })
  ) {
    if (isRichPair && (oldRawRich || newRawRich)) {
      exportRow = await createReportExport({
        kind: 'rich_edit',
        peerChatId: storedRow.chatId,
        payload: {
          rowId: storedRow.id,
          revIdx,
          chatLabel: chatRaw,
          editedAt: editedAt.toISOString(),
          mediaSummary,
          oldRawRich,
          newRawRich,
        },
      });
      mdMarkup = buildMarkdownButtonMarkup(`md:r:${exportRow.id}`);
    } else {
      mdMarkup = buildMarkdownButtonMarkup(`md:e:${storedRow.id}:${revIdx}`);
    }
  }

  const mdFilename = buildMarkdownFilename('edit', { messageId: storedRow.messageId });
  const reportOpts = {
    peer,
    ...(isTextLikePair ? { useRichTextReports } : {}),
    markdownFallback: Boolean(markdownFallback),
    mdMarkup,
    partFallbackFilename: mdFilename,
    buildMarkdownPayload: () => ({
      content: formatEditDiffMarkdown({
        row: { ...storedRow, senderName: senderRaw },
        before: storedRow,
        after: newContent,
        oldRawRich,
        newRawRich,
        chatLabel: chatRaw,
        editedAt,
        mediaSummary,
        revisionNumber: revIdx + 1,
      }),
      filename: mdFilename,
      caption: `📄 Edited message #${storedRow.messageId} rev #${revIdx + 1}`,
    }),
    ...(richMediaDiff?.changed ? { richMediaDiff, ...mediaSettings } : {}),
  };

  let res;
  try {
    res = await deliverEditDiffReport(
      conn.ownerChatId,
      storedRow,
      newContent,
      senderRaw,
      chatRaw,
      editedAt,
      reportOpts
    );
  } catch (err) {
    await safeDeleteExport(exportRow?.id);
    throw err;
  }
  if (exportRow && (!res?.ok || res?.deliveredAsMarkdown)) {
    await safeDeleteExport(exportRow.id);
  }
}
