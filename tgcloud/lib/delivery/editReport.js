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
import { formatRichMediaDiffSummary } from '../rich/project/media.js';
import { isRichTextReportsEnabled } from '../settings/service.js';
import { mediaSupportsCaption, sendArchiveCopy } from './archiveCopy.js';
import { sendHtmlMessage, sendTextSafely } from './client.js';
import {
  deliverClassicWithMarkdownFallback,
  deliverRichWithMarkdownFallback,
} from './fallbackLadder.js';
import { mergeReplyMarkups } from './interactiveClient.js';
import { buildEditDiffMediaItems, deliverWithRichMedia } from './mediaChunkRunner.js';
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
  const { replyMarkup, rethrowBadRequest, ...baseOpts } = deliveryOpts;
  const badReqOpt = Boolean(rethrowBadRequest);
  if (compactHtml) {
    const sent = await sendHtmlMessage(ownerChatId, compactHtml, {
      ...baseOpts,
      replyMarkup,
      rethrowBadRequest: badReqOpt,
      label: 'editedCompact',
    });
    return { ok: Boolean(sent), message: sent ?? null };
  }

  const headerMsg = await sendHtmlMessage(ownerChatId, [...headerLines, LABELS.divider].join('\n'), {
    ...baseOpts,
    rethrowBadRequest: badReqOpt,
    label: 'editedHeader',
  });
  const headerId = headerMsg?.message_id;
  const beforePart = getDisplayTextAndEntities(storedRow);
  const afterPart = getDisplayTextAndEntities(newContent);

  const beforeRes = await sendPreparedEditPart(
    ownerChatId,
    prependPrefixWithEntities('🔴 Before:\n', beforePart.text, beforePart.entities),
    headerId,
    { ...baseOpts, rethrowBadRequest: badReqOpt }
  );
  const afterRes = await sendPreparedEditPart(
    ownerChatId,
    prependPrefixWithEntities('🟢 After:\n', afterPart.text, afterPart.entities),
    headerId,
    { ...baseOpts, replyMarkup, rethrowBadRequest: badReqOpt }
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

  const sendReport = async (mediaMarkup) => {
    const combinedMarkup = mergeReplyMarkups(mediaMarkup, options.mdMarkup);

    if (!useRich || !isTextLike) {
      const res = await sendArchiveCopy(ownerChatId, record, headerHtml, {
        peer: options.peer,
        messageThreadId: options.messageThreadId,
        rethrowTopicError: options.rethrowTopicError,
        disableNotification: true,
        replyMarkup: combinedMarkup,
        markdownFallback: Boolean(options.markdownFallback),
        buildMarkdownPayload: options.buildMarkdownPayload,
      });
      return {
        ok: Boolean(res?.ok),
        message: res?.message ?? null,
        deliveredAsMarkdown: Boolean(res?.deliveredAsMarkdown),
        threadId: res?.threadId,
      };
    }

    const rawText = typeof record.text === 'string' ? record.text : '';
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
      deliverRichWithMarkdownFallback(ownerChatId, payloads, {
        ...deliveryOpts,
        replyMarkup: combinedMarkup,
        label: 'editedUnarchivedRich',
        markdownFallback: Boolean(options.markdownFallback),
        isShortText: rawText.length <= MAX_TEXT_LENGTH,
        buildMarkdownPayload: options.buildMarkdownPayload,
        partFallbackFilename: options.partFallbackFilename,
        singlePartClassicSend: async (classicOpts) =>
          await sendArchiveCopy(ownerChatId, record, headerHtml, {
            ...classicOpts,
            disableNotification: true,
            markdownFallback: false,
          }),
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

  const sendReport = async (mediaMarkup) => {
    const combinedMarkup = mergeReplyMarkups(mediaMarkup, options.mdMarkup);

    return await withEditTopic(ownerChatId, options, async (deliveryOpts) => {
      if (!useRich || !isTextOnlyEdit) {
        if (
          options.markdownFallback === true &&
          typeof options.buildMarkdownPayload === 'function'
        ) {
          return await deliverClassicWithMarkdownFallback(
            ownerChatId,
            (classicOpts) =>
              sendClassicEditDiff(ownerChatId, storedRow, newContent, headerLines, compactHtml, mediaChanged, {
                ...deliveryOpts,
                ...classicOpts,
                replyMarkup: combinedMarkup,
              }),
            {
              ...deliveryOpts,
              replyMarkup: combinedMarkup,
              label: 'editedDiffClassic',
              markdownFallback: true,
              buildMarkdownPayload: options.buildMarkdownPayload,
            }
          );
        }
        const res = await sendClassicEditDiff(
          ownerChatId,
          storedRow,
          newContent,
          headerLines,
          compactHtml,
          mediaChanged,
          { ...deliveryOpts, replyMarkup: combinedMarkup }
        );
        return { ...res, deliveredAsMarkdown: false };
      }

      const oldLen = typeof storedRow.text === 'string' ? storedRow.text.length : 0;
      const newLen = typeof newContent.text === 'string' ? newContent.text.length : 0;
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

      return await deliverRichWithMarkdownFallback(ownerChatId, payloads, {
        ...deliveryOpts,
        replyMarkup: combinedMarkup,
        label: 'editedDiffRich',
        markdownFallback: Boolean(options.markdownFallback),
        isShortText: compactHtml !== null || oldLen + newLen <= MAX_TEXT_LENGTH,
        buildMarkdownPayload: options.buildMarkdownPayload,
        partFallbackFilename: options.partFallbackFilename,
        singlePartClassicSend: async (classicOpts) =>
          await sendClassicEditDiff(ownerChatId, storedRow, newContent, headerLines, compactHtml, mediaChanged, {
            ...classicOpts,
            disableNotification: true,
          }),
      });
    });
  };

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
