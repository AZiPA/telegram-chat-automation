import {
  HEADERS,
  LABELS,
  MAX_DELETE_BATCH,
  NOTIFY_UNARCHIVED_DELETES,
  formatHtmlTimestamp,
  getMediaTypeLabel,
} from '../config.js';
import { getActiveOwnerConnection } from '../db/connectionRepo.js';
import { claimDeletedBatch, findMessagesByIds, rollbackDeletedClaim } from '../db/messageRepo.js';
import { findRichMessageData, findRichMessageDataByIds } from '../db/richDataRepo.js';
import { sendArchiveCopy } from '../delivery/archiveCopy.js';
import { sendDeletedBatchDigest } from '../delivery/batchDigest.js';
import { sendHtmlMessage } from '../delivery/client.js';
import { mergeReplyMarkups } from '../delivery/interactiveClient.js';
import { buildMarkdownButtonMarkup } from '../delivery/markdownUpload.js';
import { deliverWithRichMedia } from '../delivery/mediaChunkRunner.js';
import { sendWithPeerTopic } from '../delivery/topics.js';
import { escapeHtml, formatSenderRaw } from '../media/formatting.js';
import { getEffectiveMediaType, isRichMessageRow, isTextLikeRow } from '../media/predicates.js';
import { formatBatchFooterNotes } from '../rich/batchFormat.js';
import {
  buildMarkdownFilename,
  formatSingleDeleteMarkdown,
  shouldAttachMarkdownButton,
} from '../rich/export/reportMarkdown.js';
import { getSetting, isRichTextReportsEnabled } from '../settings/service.js';

function buildSingleDeleteHeader(row, chatRaw, deletedAt, extraFooterNotes = []) {
  const senderRaw = row.senderName || chatRaw;
  const lines = [
    HEADERS.deletedMessage,
    `${LABELS.sender}: ${escapeHtml(senderRaw)}`,
    `${LABELS.chat}: ${escapeHtml(chatRaw)}`,
    `${LABELS.mediaType}: ${escapeHtml(getMediaTypeLabel(getEffectiveMediaType(row)))}`,
    `${LABELS.sentAt}: ${formatHtmlTimestamp(row.createdAt)}`,
    `${LABELS.deletedAt}: ${formatHtmlTimestamp(deletedAt)}`,
  ];
  if (row.extra?.forwardOrigin) {
    lines.push(`${LABELS.forwardOrigin}: ${escapeHtml(row.extra.forwardOrigin)}`);
  }
  for (const note of extraFooterNotes) {
    lines.push(escapeHtml(note));
  }
  lines.push(LABELS.divider);
  return lines.join('\n');
}

async function sendPeerNotice(ownerChatId, peer, html, label) {
  await sendWithPeerTopic(ownerChatId, peer, (threadId, isRetry) =>
    sendHtmlMessage(ownerChatId, html, {
      label,
      messageThreadId: threadId,
      rethrowTopicError: Boolean(threadId) && !isRetry,
    })
  );
}

/** Processes `deleted_business_messages`, delivering single or up-to-100 batch digests to the contact's topic. */
export async function handleDeletedBusinessMessages(payload) {
  const conn = await getActiveOwnerConnection(payload.business_connection_id);
  if (!conn) return;

  const uniqueMessageIds = [...new Set(payload.message_ids.filter((id) => typeof id === 'number'))];
  if (uniqueMessageIds.length === 0) return;

  const existingRows = await findMessagesByIds(conn.connectionId, payload.chat.id, uniqueMessageIds);
  const existingByMsgId = new Map(existingRows.map((row) => [row.messageId, row]));
  const unknownIds = uniqueMessageIds.filter((id) => !existingByMsgId.has(id));

  const eligibleIds = existingRows
    .filter((row) => row.isIncoming === true && row.notifiedDeleteAt == null)
    .map((row) => row.messageId)
    .sort((a, b) => a - b);

  let claimedRows = [];
  let overflowCount = 0;
  const deletedAt = new Date();

  if (eligibleIds.length > 0) {
    const idsToClaim = eligibleIds.slice(0, MAX_DELETE_BATCH);
    overflowCount = Math.max(0, eligibleIds.length - MAX_DELETE_BATCH);
    claimedRows = await claimDeletedBatch(conn.connectionId, payload.chat.id, idsToClaim, deletedAt);
  }

  const chatRaw = formatSenderRaw(null, payload.chat);
  const unarchivedIds = NOTIFY_UNARCHIVED_DELETES ? unknownIds : [];
  const peer = payload.chat;

  if (claimedRows.length === 0) {
    if (unarchivedIds.length === 0) return;
    const n = unarchivedIds.length;
    const standaloneNotice =
      `ℹ️ ${n} unarchived message${n === 1 ? '' : 's'} (likely sent before the bot was connected) ` +
      `${n === 1 ? 'was' : 'were'} deleted in chat ${escapeHtml(chatRaw)}.`;
    await sendPeerNotice(conn.ownerChatId, peer, standaloneNotice, 'unarchivedDeleteSummary');
    return;
  }

  if (claimedRows.length === 1) {
    const row = claimedRows[0];
    const isTextLike = isTextLikeRow(row);
    const isRich = isRichMessageRow(row);
    const richData = isRich
      ? await findRichMessageData(conn.connectionId, row.chatId, row.messageId)
      : null;
    const richMediaItems = Array.isArray(richData?.mediaItems) ? richData.mediaItems : [];

    const [useRichTextReports, markdownFallback, markdownButton, richMediaMode, mediaChunkBudget] =
      await Promise.all([
        isTextLike ? isRichTextReportsEnabled() : Promise.resolve(false),
        isTextLike ? getSetting('markdownFallback') : Promise.resolve(false),
        isTextLike ? getSetting('markdownButton') : Promise.resolve('off'),
        richMediaItems.length > 0 ? getSetting('richIncomingMedia') : Promise.resolve('text_only'),
        richMediaItems.length > 0 ? getSetting('mediaChunkBudget') : Promise.resolve(undefined),
      ]);

    const extraFooterNotes = formatBatchFooterNotes(unarchivedIds, overflowCount);
    const mdFilename = buildMarkdownFilename('delete', { messageId: row.messageId });
    const mdMarkup =
      isTextLike &&
      shouldAttachMarkdownButton(markdownButton, {
        kind: 'delete',
        isRichMessage: isRich,
        text: row.text,
      })
        ? buildMarkdownButtonMarkup(`md:d:${row.id}`)
        : undefined;

    const buildMarkdownPayload = isTextLike
      ? () => ({
          content: formatSingleDeleteMarkdown({
            row,
            rawRich: richData?.rawRich ?? null,
            chatLabel: chatRaw,
            deletedAt,
          }),
          filename: mdFilename,
          caption: `📄 Deleted message #${row.messageId}`,
        })
      : undefined;

    const archiveOpts = isTextLike
      ? {
          peer,
          useRichTextReports,
          markdownFallback: Boolean(markdownFallback),
          buildMarkdownPayload,
          partFallbackFilename: mdFilename,
          richDeleteMeta: {
            senderLabel: row.senderName || chatRaw,
            chatLabel: chatRaw,
            sentAt: row.createdAt,
            deletedAt,
            messageId: row.messageId,
            forwardOrigin: row.extra?.forwardOrigin ?? null,
            isRichMessage: isRich,
            extraFooterNotes,
          },
        }
      : { peer };

    const headerHtml = buildSingleDeleteHeader(row, chatRaw, deletedAt, extraFooterNotes);
    const res = await deliverWithRichMedia({
      ownerChatId: conn.ownerChatId,
      peerChatId: row.chatId,
      sourceType: 'rich_delete',
      items: richMediaItems,
      mode: richMediaMode,
      budget: mediaChunkBudget,
      disableNotification: false,
      sendReport: (mediaMarkup) => {
        const combinedMarkup = mergeReplyMarkups(mediaMarkup, mdMarkup);
        return sendArchiveCopy(
          conn.ownerChatId,
          row,
          headerHtml,
          combinedMarkup ? { ...archiveOpts, replyMarkup: combinedMarkup } : archiveOpts
        );
      },
    });
    if (!res?.ok) await rollbackDeletedClaim([row.id]);
    return;
  }

  // Batch delete (2..100 claimed rows) — unarchivedIds and overflowCount are integrated into the digest footer.
  const [
    useRichTextReports,
    batchMediaMode,
    richIncomingMedia,
    mediaChunkBudget,
    markdownFallback,
    markdownButton,
  ] = await Promise.all([
    isRichTextReportsEnabled(),
    getSetting('batchMediaMode'),
    getSetting('richIncomingMedia'),
    getSetting('mediaChunkBudget'),
    getSetting('markdownFallback'),
    getSetting('markdownButton'),
  ]);

  const richMsgIds = claimedRows.filter(isRichMessageRow).map((r) => r.messageId);
  const shouldEagerLoadRich =
    richMsgIds.length > 0 && batchMediaMode !== 'text_only' && richIncomingMedia !== 'text_only';
  const richDataByMsgId = shouldEagerLoadRich
    ? await findRichMessageDataByIds(conn.connectionId, payload.chat.id, richMsgIds)
    : null;
  const loadRichDataMap =
    richMsgIds.length > 0 && !richDataByMsgId
      ? () => findRichMessageDataByIds(conn.connectionId, payload.chat.id, richMsgIds)
      : undefined;

  const { failedIds } = await sendDeletedBatchDigest(conn.ownerChatId, claimedRows, null, {
    peer,
    chatRaw,
    deletedAt,
    connectionId: conn.connectionId,
    unarchivedIds,
    overflowCount,
    richDataByMsgId,
    loadRichDataMap,
    useRichTextReports,
    batchMediaMode,
    richIncomingMedia,
    mediaChunkBudget,
    markdownFallback: Boolean(markdownFallback),
    markdownButton,
  });

  if (failedIds.length > 0) await rollbackDeletedClaim(failedIds);
}
