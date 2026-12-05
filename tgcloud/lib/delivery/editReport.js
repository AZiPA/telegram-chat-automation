import { HEADERS, LABELS, MAX_TEXT_LENGTH, USE_RICH_TEXT_REPORTS } from '../config.js';
import {
  buildEditHeaderLines,
  buildUnarchivedHeaderHtml,
  getDisplayTextAndEntities,
  tryBuildCompactEditHtml,
} from '../media/editFormat.js';
import { isRichMessageRow, isTextLikeRow } from '../media/predicates.js';
import { prependPrefixWithEntities } from '../media/textEdit.js';
import { buildRichEditPayloads, buildRichUnarchivedEditPayloads } from '../rich/editFormat.js';
import { formatRichMediaDiffSummary } from '../rich/extractMedia.js';
import { isRichTextReportsEnabled } from '../settings/service.js';
import { mediaSupportsCaption, sendArchiveCopy } from './archiveCopy.js';
import { sendHtmlMessage, sendTextSafely } from './client.js';
import { buildEditDiffMediaItems, deliverWithRichMedia } from './mediaChunkRunner.js';
import { sendRichReportSequence } from './richSequence.js';
import { sendWithPeerTopic } from './topics.js';

async function sendPreparedEditPart(chatId, prepared, replyToMessageId, deliveryOpts) {
  const entities = prepared.text.length <= MAX_TEXT_LENGTH ? prepared.entities : undefined;
  return await sendTextSafely(chatId, prepared.text, {
    ...deliveryOpts,
    replyToMessageId,
    maxLen: MAX_TEXT_LENGTH,
    entities,
  });
}

async function sendLabeledMediaCopy(ownerChatId, record, captionText, labelHtml, headerId, baseOpts) {
  if (!record.fileId) return null;
  if (mediaSupportsCaption(record.mediaType)) {
    return await sendArchiveCopy(ownerChatId, { ...record, caption: captionText, captionEntities: null }, null, {
      ...baseOpts,
      replyToMessageId: headerId,
    });
  }
  const labelMsg = await sendHtmlMessage(ownerChatId, labelHtml, {
    ...baseOpts,
    replyToMessageId: headerId,
    label: 'editedMediaLabel',
  });
  return await sendArchiveCopy(ownerChatId, { ...record, caption: null, captionEntities: null }, null, {
    ...baseOpts,
    replyToMessageId: labelMsg?.message_id ?? headerId,
  });
}

async function withEditTopic(ownerChatId, options, fn) {
  if (options.peer && options.messageThreadId === undefined) {
    return await sendWithPeerTopic(ownerChatId, options.peer, async (threadId, isRetry) => {
      const res = await fn({
        messageThreadId: threadId,
        disableNotification: true,
        rethrowTopicError: Boolean(threadId) && !isRetry,
      });
      return { ...res, threadId };
    });
  }
  const res = await fn({
    messageThreadId: options.messageThreadId,
    disableNotification: true,
    rethrowTopicError: Boolean(options.rethrowTopicError),
  });
  return { ...res, threadId: options.messageThreadId };
}

async function sendClassicEditDiff(ownerChatId, storedRow, newContent, headerLines, compactHtml, mediaChanged, deliveryOpts) {
  const { replyMarkup, ...baseOpts } = deliveryOpts;
  if (compactHtml) {
    const sent = await sendHtmlMessage(ownerChatId, compactHtml, { ...baseOpts, replyMarkup, label: 'editedCompact' });
    return { ok: Boolean(sent), message: sent ?? null };
  }

  const headerMsg = await sendHtmlMessage(ownerChatId, [...headerLines, LABELS.divider].join('\n'), {
    ...baseOpts,
    label: 'editedHeader',
  });
  const headerId = headerMsg?.message_id;
  const beforePart = getDisplayTextAndEntities(storedRow);
  const afterPart = getDisplayTextAndEntities(newContent);

  const beforeRes = await sendPreparedEditPart(
    ownerChatId,
    prependPrefixWithEntities('🔴 Before:\n', beforePart.text, beforePart.entities),
    headerId,
    baseOpts
  );
  const afterRes = await sendPreparedEditPart(
    ownerChatId,
    prependPrefixWithEntities('🟢 After:\n', afterPart.text, afterPart.entities),
    headerId,
    { ...baseOpts, replyMarkup }
  );

  let allOk = Boolean(headerMsg) && beforeRes.ok && afterRes.ok;
  let lastMsg = afterRes.message ?? beforeRes.message ?? headerMsg ?? null;

  if (mediaChanged) {
    const copies = [
      await sendLabeledMediaCopy(ownerChatId, storedRow, '🔴 Previous media', HEADERS.editedPreviousMedia, headerId, baseOpts),
      await sendLabeledMediaCopy(ownerChatId, newContent, '🟢 New media', HEADERS.editedNewMedia, headerId, baseOpts),
    ];
    for (const copy of copies) {
      if (!copy) continue;
      allOk = allOk && copy.ok;
      if (copy.message) lastMsg = copy.message;
    }
  }
  return { ok: allOk, message: lastMsg };
}

async function resolveUseRichReports(explicitFlag) {
  if (typeof explicitFlag === 'boolean') return explicitFlag;
  try {
    return await isRichTextReportsEnabled();
  } catch {
    return USE_RICH_TEXT_REPORTS;
  }
}

/** Reports an edit to an unarchived pre-bot message silently inside the contact's topic. */
export async function deliverUnarchivedEditReport(ownerChatId, record, senderRaw, chatRaw, editedAt, options = {}) {
  const headerHtml = buildUnarchivedHeaderHtml(record, senderRaw, chatRaw, editedAt);
  const isTextLike = isTextLikeRow(record);
  const useRich = isTextLike ? await resolveUseRichReports(options.useRichTextReports) : false;

  const sendReport = async (replyMarkup) => {
    if (!useRich || !isTextLike) {
      const res = await sendArchiveCopy(ownerChatId, record, headerHtml, {
        peer: options.peer,
        messageThreadId: options.messageThreadId,
        rethrowTopicError: options.rethrowTopicError,
        disableNotification: true,
        replyMarkup,
      });
      return { ok: Boolean(res?.ok), message: res?.message ?? null, threadId: res?.threadId };
    }

    const payloads = buildRichUnarchivedEditPayloads({
      text: record.text,
      entities: record.entities,
      senderLabel: senderRaw || record.senderName || 'Unknown',
      chatLabel: chatRaw,
      editedAt,
      messageId: record.messageId,
      forwardOrigin: record.extra?.forwardOrigin ?? null,
      isRichMessage: isRichMessageRow(record),
    });

    return await withEditTopic(ownerChatId, options, (deliveryOpts) =>
      sendRichReportSequence(ownerChatId, payloads, {
        ...deliveryOpts,
        replyMarkup,
        label: 'editedUnarchivedRich',
        singlePartClassicFallback: async (classicOpts) => {
          const res = await sendArchiveCopy(ownerChatId, record, headerHtml, { ...classicOpts, disableNotification: true });
          return res.ok ? res.message : null;
        },
      })
    );
  };

  return await deliverWithRichMedia({
    ownerChatId,
    peerChatId: record.chatId,
    sourceType: 'rich_edit_unarchived',
    items: options.richMediaItems ?? [],
    mode: options.richMediaMode,
    budget: options.mediaChunkBudget,
    disableNotification: true,
    sendReport,
  });
}

/** Delivers an edit report silently using Rich Messages (for text/rich edits) or classic Bot API modes. */
export async function deliverEditDiffReport(ownerChatId, storedRow, newContent, senderRaw, chatRaw, editedAt, options = {}) {
  const mediaChanged = (storedRow.fileUniqueId ?? null) !== (newContent.fileUniqueId ?? null);
  const mediaSummary = formatRichMediaDiffSummary(options.richMediaDiff);
  const headerLines = buildEditHeaderLines(storedRow, newContent, senderRaw, chatRaw, editedAt, mediaChanged, mediaSummary);
  const compactHtml = tryBuildCompactEditHtml(headerLines, storedRow, newContent);
  const isTextOnlyEdit = isTextLikeRow(storedRow) && isTextLikeRow(newContent) && !mediaChanged;
  const useRich = isTextOnlyEdit ? await resolveUseRichReports(options.useRichTextReports) : false;

  const sendReport = async (replyMarkup) =>
    await withEditTopic(ownerChatId, options, async (deliveryOpts) => {
      if (!useRich || !isTextOnlyEdit) {
        return await sendClassicEditDiff(ownerChatId, storedRow, newContent, headerLines, compactHtml, mediaChanged, {
          ...deliveryOpts,
          replyMarkup,
        });
      }

      const payloads = buildRichEditPayloads({
        oldText: storedRow.text,
        oldEntities: storedRow.entities,
        newText: newContent.text,
        newEntities: newContent.entities,
        senderLabel: senderRaw || storedRow.senderName || 'Unknown',
        chatLabel: chatRaw,
        editedAt,
        messageId: storedRow.messageId,
        forwardOrigin: newContent.extra?.forwardOrigin || storedRow.extra?.forwardOrigin || null,
        isRichMessage: isRichMessageRow(storedRow) || isRichMessageRow(newContent),
        mediaSummary,
      });

      return await sendRichReportSequence(ownerChatId, payloads, {
        ...deliveryOpts,
        replyMarkup,
        label: 'editedDiffRich',
        singlePartClassicFallback: async (classicOpts) => {
          const res = await sendClassicEditDiff(ownerChatId, storedRow, newContent, headerLines, compactHtml, mediaChanged, {
            ...classicOpts,
            disableNotification: true,
          });
          return res.ok ? res.message : null;
        },
      });
    });

  return await deliverWithRichMedia({
    ownerChatId,
    peerChatId: storedRow.chatId,
    sourceType: 'rich_edit',
    items: buildEditDiffMediaItems(options.richMediaDiff),
    mode: options.richMediaMode,
    budget: options.mediaChunkBudget,
    disableNotification: true,
    sendReport,
  });
}
