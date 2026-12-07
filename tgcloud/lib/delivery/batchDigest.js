import { MAX_DIGEST_LENGTH, MAX_TEXT_LENGTH, USE_RICH_TEXT_REPORTS } from '../config.js';
import { createReportExport, deleteReportExport } from '../db/reportExportRepo.js';
import { isRichMessageRow } from '../media/predicates.js';
import { splitTextSafely } from '../media/textEdit.js';
import {
  BATCH_MAX_RICH_CHUNKS,
  CLASSIC_BATCH_MAX_CHUNKS,
  buildClassicBatchDigest,
  buildRichBatchDigest,
  buildRichBatchSummaryPayload,
} from '../rich/batchFormat.js';
import {
  buildMarkdownFilename,
  formatBatchDeleteMarkdown,
  shouldAttachMarkdownButton,
} from '../rich/export/reportMarkdown.js';
import {
  isDeletedTopicError,
  isRichContentError,
  sendHtmlMessage,
  sendTextSafely,
} from './client.js';
import {
  deliverClassicWithMarkdownFallback,
  deliverRichWithMarkdownFallback,
} from './fallbackLadder.js';
import { mergeReplyMarkups } from './interactiveClient.js';
import { buildMarkdownButtonMarkup, sendMarkdownDocument } from './markdownUpload.js';
import { deliverWithRichMedia } from './mediaChunkRunner.js';
import { sendRichMessage } from './richClient.js';
import { sendRichReportSequence } from './richSequence.js';
import { sendWithPeerTopic } from './topics.js';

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

function isDeliverableClassicMedia(row) {
  return Boolean(row && CLASSIC_MEDIA_TYPES.has(row.mediaType) && row.fileId);
}

function buildClassicMediaItem(row, classicIndex) {
  return {
    index: classicIndex,
    mediaType: row.mediaType,
    fileId: row.fileId,
    fileUniqueId: row.fileUniqueId ?? null,
    fileSize: typeof row.fileSize === 'number' ? row.fileSize : null,
    fileName: row.fileName ?? null,
    mimeType: row.mimeType ?? null,
    caption: typeof row.caption === 'string' ? row.caption : null,
    captionEntities:
      Array.isArray(row.captionEntities) && row.captionEntities.length > 0
        ? row.captionEntities
        : null,
    groupKey: row.mediaGroupId ? `album:${row.mediaGroupId}` : null,
  };
}

/**
 * Normalizes all deliverable media from a deleted message batch into a single `MediaItem[]` queue:
 * - Classic media rows preserve original albums under `groupKey: "album:<mediaGroupId>"`,
 *   grouped together at each album's first chronological position so interleaved messages never split albums.
 * - Embedded `rich_message` media items (when `includeRichEmbeddedMedia` is true) are included with
 *   per-message namespaced `groupKey: "rich:<messageId>:<groupKey>"` and `labelPrefix: "Msg #<messageId>"`
 *   so distinct rich messages never merge albums.
 *
 * @param {object[]} claimedRows
 * @param {Map<number, object>|null} [richDataByMsgId=null]
 * @param {boolean} [includeRichEmbeddedMedia=true]
 * @returns {{ items: Array<object>, mediaIndexByRowId: Map<number, number>, embeddedMediaCount: number }}
 */
export function normalizeBatchMediaItems(
  claimedRows,
  richDataByMsgId = null,
  includeRichEmbeddedMedia = true
) {
  const sorted = Array.isArray(claimedRows)
    ? [...claimedRows].sort((a, b) => (a?.messageId ?? 0) - (b?.messageId ?? 0))
    : [];

  const albumRowsByGroupId = new Map();
  for (const row of sorted) {
    if (isDeliverableClassicMedia(row) && row.mediaGroupId) {
      if (!albumRowsByGroupId.has(row.mediaGroupId)) {
        albumRowsByGroupId.set(row.mediaGroupId, []);
      }
      albumRowsByGroupId.get(row.mediaGroupId).push(row);
    }
  }

  const emittedAlbums = new Set();
  const items = [];
  const mediaIndexByRowId = new Map();
  let classicIndex = 0;
  let embeddedMediaCount = 0;

  for (const row of sorted) {
    if (isDeliverableClassicMedia(row)) {
      if (row.mediaGroupId) {
        if (emittedAlbums.has(row.mediaGroupId)) continue;
        emittedAlbums.add(row.mediaGroupId);
        for (const albumRow of albumRowsByGroupId.get(row.mediaGroupId)) {
          classicIndex += 1;
          items.push(buildClassicMediaItem(albumRow, classicIndex));
          if (albumRow.id != null) mediaIndexByRowId.set(albumRow.id, classicIndex);
        }
      } else {
        classicIndex += 1;
        items.push(buildClassicMediaItem(row, classicIndex));
        if (row.id != null) mediaIndexByRowId.set(row.id, classicIndex);
      }
      continue;
    }

    if (isRichMessageRow(row)) {
      const richData = richDataByMsgId instanceof Map ? richDataByMsgId.get(row.messageId) : null;
      const richItems = Array.isArray(richData?.mediaItems) ? richData.mediaItems : null;
      if (richItems) {
        embeddedMediaCount += richItems.length;
        if (includeRichEmbeddedMedia) {
          for (const ri of richItems) {
            if (!ri || typeof ri !== 'object') continue;
            items.push({
              ...ri,
              labelPrefix: `Msg #${row.messageId}`,
              groupKey: ri.groupKey ? `rich:${row.messageId}:${ri.groupKey}` : null,
            });
          }
        }
      } else if (typeof row.extra?.richMediaCount === 'number' && row.extra.richMediaCount > 0) {
        embeddedMediaCount += row.extra.richMediaCount;
      }
    }
  }

  return { items, mediaIndexByRowId, embeddedMediaCount };
}

function mapToPlainObject(map) {
  const obj = {};
  if (!(map instanceof Map)) return obj;
  for (const [k, v] of map.entries()) {
    obj[String(k)] = v;
  }
  return obj;
}

async function withBatchTopic(ownerChatId, options, fn) {
  if (options.peer && options.messageThreadId === undefined) {
    return await sendWithPeerTopic(ownerChatId, options.peer, async (threadId, isRetry) => {
      const res = await fn({
        messageThreadId: threadId,
        disableNotification: Boolean(options.disableNotification),
        rethrowTopicError: Boolean(threadId) && !isRetry,
      });
      return { ...res, threadId };
    });
  }
  const res = await fn({
    messageThreadId: options.messageThreadId,
    disableNotification: Boolean(options.disableNotification),
    rethrowTopicError: Boolean(options.rethrowTopicError),
  });
  return { ...res, threadId: options.messageThreadId };
}

async function sendClassicChunks(ownerChatId, headerHtml, textChunks, replyMarkup, deliveryOpts) {
  const rethrowBadRequest = Boolean(deliveryOpts.rethrowBadRequest);
  const headerMsg = headerHtml
    ? await sendHtmlMessage(ownerChatId, headerHtml, {
        messageThreadId: deliveryOpts.messageThreadId,
        disableNotification: deliveryOpts.disableNotification,
        rethrowTopicError: deliveryOpts.rethrowTopicError,
        rethrowBadRequest,
        label: 'sendDeletedBatchHeader',
      })
    : null;
  if (headerHtml && !headerMsg) return { ok: false, message: null };
  const headerId = headerMsg?.message_id;

  let lastSent = headerMsg ?? null;
  for (let i = 0; i < textChunks.length; i += 1) {
    const isLast = i === textChunks.length - 1;
    const res = await sendTextSafely(ownerChatId, textChunks[i], {
      messageThreadId: deliveryOpts.messageThreadId,
      disableNotification: deliveryOpts.disableNotification,
      replyToMessageId: headerId,
      replyMarkup: isLast ? replyMarkup : undefined,
      rethrowTopicError: deliveryOpts.rethrowTopicError,
      rethrowBadRequest: rethrowBadRequest && i === 0,
      maxLen: MAX_DIGEST_LENGTH,
    });
    if (!res.ok) return { ok: false, message: lastSent };
    lastSent = res.message ?? lastSent;
  }
  return { ok: true, message: lastSent };
}

async function safeDeleteExport(exportId) {
  if (!exportId) return;
  try {
    await deleteReportExport(exportId);
  } catch (err) {
    console.warn('[batchDigest] Failed to clean up orphan report_exports row:', {
      exportId,
      error: err?.message ?? String(err),
    });
  }
}

/**
 * Delivers a deleted message batch (up to 100 messages) in chronological order:
 * - Rich mode: 1–3 searchable Rich chunks (or 1 compact Rich Summary + 1 complete `.md` file when `> 3` chunks and `markdownFallback` is enabled).
 * - Classic mode: chronological plain digest split at `MAX_DIGEST_LENGTH` (or 1 compact summary + `.md` when `> 3` chunks and `markdownFallback` is enabled).
 * - Unified media queue (classic albums + embedded `rich_message` media) delivered via `mediaChunkRunner.js` honoring `batchMediaMode` and `mediaChunkBudget`.
 * - Rolls back `claimedRows` ONLY when digest delivery itself fails (`!reportRes.ok`), never on post-digest media chunk pause.
 *
 * @param {number} ownerChatId
 * @param {object[]} claimedRows
 * @param {string|null} headerHtml
 * @param {object} [options={}]
 * @returns {Promise<{ deliveredIds: number[], failedIds: number[], deliveredAsMarkdown: boolean }>}
 */
export async function sendDeletedBatchDigest(
  ownerChatId,
  claimedRows,
  headerHtml,
  options = {}
) {
  if (!Array.isArray(claimedRows) || claimedRows.length === 0) {
    return { deliveredIds: [], failedIds: [], deliveredAsMarkdown: false };
  }

  const sortedRows = [...claimedRows].sort((a, b) => (a?.messageId ?? 0) - (b?.messageId ?? 0));
  const allRowIds = sortedRows.map((r) => r.id);
  const peerChatId = options.peer?.id ?? sortedRows[0]?.chatId ?? 0;
  const chatLabel = options.chatRaw || sortedRows[0]?.senderName || `Chat ${peerChatId}`;
  const deletedAt = options.deletedAt ?? new Date();
  const unarchivedIds = Array.isArray(options.unarchivedIds) ? options.unarchivedIds : [];
  const overflowCount =
    typeof options.overflowCount === 'number' && options.overflowCount > 0
      ? Math.floor(options.overflowCount)
      : 0;

  const useRich =
    typeof options.useRichTextReports === 'boolean'
      ? options.useRichTextReports
      : USE_RICH_TEXT_REPORTS;
  const markdownFallback = options.markdownFallback !== false;
  const markdownButton =
    typeof options.markdownButton === 'string' ? options.markdownButton : 'smart';
  const batchMediaMode =
    typeof options.batchMediaMode === 'string' ? options.batchMediaMode : 'auto_chunk';
  const includeRichEmbedded = options.richIncomingMedia !== 'text_only';

  let cachedRichDataMap =
    options.richDataByMsgId instanceof Map ? options.richDataByMsgId : null;
  const getRichDataMap = async () => {
    if (cachedRichDataMap) return cachedRichDataMap;
    if (typeof options.loadRichDataMap === 'function') {
      const loaded = await options.loadRichDataMap();
      cachedRichDataMap = loaded instanceof Map ? loaded : new Map();
      return cachedRichDataMap;
    }
    cachedRichDataMap = new Map();
    return cachedRichDataMap;
  };

  const { items: unifiedMediaItems, mediaIndexByRowId, embeddedMediaCount } =
    normalizeBatchMediaItems(sortedRows, cachedRichDataMap, includeRichEmbedded);

  const mdFilename = buildMarkdownFilename('batch', { deletedAt });
  const buildMarkdownPayload = async () => {
    const richMap = await getRichDataMap();
    return {
      content: formatBatchDeleteMarkdown({
        rows: sortedRows,
        richDataByMsgId: richMap,
        chatLabel,
        deletedAt,
        unarchivedIds,
        overflowCount,
        mediaIndexByRowId,
      }),
      filename: mdFilename,
      caption: `📄 Deleted batch (${sortedRows.length} messages)`,
    };
  };

  const digestParams = {
    rows: sortedRows,
    chatLabel,
    deletedAt,
    unarchivedIds,
    overflowCount,
    mediaIndexByRowId,
    embeddedMediaCount,
  };

  let richDigest = null;
  let classicDigest = null;
  let classicChunks = [];
  let isAutoMarkdownSummary = false;

  if (useRich) {
    richDigest = buildRichBatchDigest({
      ...digestParams,
      maxRichChunks: BATCH_MAX_RICH_CHUNKS,
    });
    isAutoMarkdownSummary = richDigest.exceedsRichThreshold && markdownFallback;
  } else {
    classicDigest = buildClassicBatchDigest(digestParams);
    classicChunks = splitTextSafely(classicDigest.digestText, MAX_DIGEST_LENGTH);
    isAutoMarkdownSummary = classicChunks.length > CLASSIC_BATCH_MAX_CHUNKS && markdownFallback;
  }

  // Create a lightweight report_exports row ONLY when a 📄 .md button will actually be attached
  // (never when the full .md file is already being sent inline).
  let exportRow = null;
  let mdMarkup;
  if (
    !isAutoMarkdownSummary &&
    shouldAttachMarkdownButton(markdownButton, {
      kind: 'batch',
      claimedCount: sortedRows.length,
      deliveredAsMarkdown: false,
    })
  ) {
    exportRow = await createReportExport({
      kind: 'batch_delete',
      peerChatId,
      payload: {
        rowIds: allRowIds,
        connectionId: options.connectionId ?? sortedRows[0]?.businessConnectionId ?? null,
        chatLabel,
        deletedAt: deletedAt instanceof Date ? deletedAt.toISOString() : deletedAt,
        unarchivedIds,
        overflowCount,
        mediaIndexByRowId: mapToPlainObject(mediaIndexByRowId),
      },
    });
    mdMarkup = buildMarkdownButtonMarkup(`md:b:${exportRow.id}`);
  }

  const sendReport = async (mediaMarkup) => {
    if (useRich && isAutoMarkdownSummary) {
      const summary = buildRichBatchSummaryPayload(digestParams);
      return await withBatchTopic(ownerChatId, options, async (deliveryOpts) => {
        const summaryMsg = await sendRichMessage(
          ownerChatId,
          {
            richHtml: summary.richHtml,
            richEscapedHtml: summary.richEscapedHtml,
            classicFallback: { text: summary.plainFallbackText },
          },
          { ...deliveryOpts, label: 'deletedBatchSummaryRich' }
        );
        if (!summaryMsg) return { ok: false, message: null, deliveredAsMarkdown: false };

        const mdPayload = await buildMarkdownPayload();
        try {
          const docRes = await sendMarkdownDocument(
            ownerChatId,
            mdPayload.content,
            mdPayload.filename,
            {
              ...deliveryOpts,
              caption: mdPayload.caption,
              replyToMessageId: summaryMsg.message_id,
              replyMarkup: mediaMarkup, // Never attach redundant md:* button
              rethrowBadRequest: true,
              label: 'deletedBatchGiantMd',
            }
          );
          return {
            ok: docRes.ok,
            message: docRes.ok ? docRes.message : summaryMsg,
            deliveredAsMarkdown: docRes.ok,
          };
        } catch (err) {
          if (isDeletedTopicError(err)) throw err;
          if (!isRichContentError(err)) throw err;
          console.warn(
            '[batchDigest] Giant batch .md rejected with 400; falling back to sequential Rich chunks:',
            err?.description ?? err?.message
          );
          const seqRes = await sendRichReportSequence(ownerChatId, richDigest.chunks, {
            ...deliveryOpts,
            replyToMessageId: summaryMsg.message_id,
            replyMarkup: mediaMarkup,
            label: 'deletedBatchRichOverflowFallback',
          });
          return { ...seqRes, deliveredAsMarkdown: false };
        }
      });
    }

    if (useRich) {
      const combinedMarkup = mergeReplyMarkups(mediaMarkup, mdMarkup);
      const isShortSingle =
        richDigest.chunks.length === 1 &&
        richDigest.chunks[0].plainFallbackText.length <= MAX_TEXT_LENGTH;

      return await withBatchTopic(ownerChatId, options, (deliveryOpts) =>
        deliverRichWithMarkdownFallback(ownerChatId, richDigest.chunks, {
          ...deliveryOpts,
          replyMarkup: combinedMarkup,
          label: 'deletedBatchRich',
          markdownFallback,
          isShortText: isShortSingle,
          buildMarkdownPayload,
          partFallbackFilename: mdFilename,
        })
      );
    }

    // Classic mode
    if (isAutoMarkdownSummary) {
      return await withBatchTopic(ownerChatId, options, async (deliveryOpts) => {
        const summaryMsg = await sendHtmlMessage(ownerChatId, classicDigest.summaryHtml, {
          ...deliveryOpts,
          label: 'deletedBatchSummaryClassic',
        });
        if (!summaryMsg) return { ok: false, message: null, deliveredAsMarkdown: false };

        const mdPayload = await buildMarkdownPayload();
        try {
          const docRes = await sendMarkdownDocument(
            ownerChatId,
            mdPayload.content,
            mdPayload.filename,
            {
              ...deliveryOpts,
              caption: mdPayload.caption,
              replyToMessageId: summaryMsg.message_id,
              replyMarkup: mediaMarkup, // Never attach redundant md:* button
              rethrowBadRequest: true,
              label: 'deletedBatchClassicGiantMd',
            }
          );
          return {
            ok: docRes.ok,
            message: docRes.ok ? docRes.message : summaryMsg,
            deliveredAsMarkdown: docRes.ok,
          };
        } catch (err) {
          if (isDeletedTopicError(err)) throw err;
          if (!isRichContentError(err)) throw err;
          console.warn(
            '[batchDigest] Classic oversized batch .md rejected with 400; sending text chunks:',
            err?.description ?? err?.message
          );
          const fallbackRes = await sendClassicChunks(
            ownerChatId,
            null,
            classicChunks,
            mediaMarkup,
            deliveryOpts
          );
          return { ...fallbackRes, deliveredAsMarkdown: false };
        }
      });
    }

    const combinedMarkup = mergeReplyMarkups(mediaMarkup, mdMarkup);
    const effectiveHeaderHtml = headerHtml || classicDigest.headerHtml;
    return await withBatchTopic(ownerChatId, options, (deliveryOpts) =>
      deliverClassicWithMarkdownFallback(
        ownerChatId,
        (classicOpts) =>
          sendClassicChunks(ownerChatId, effectiveHeaderHtml, classicChunks, combinedMarkup, {
            ...deliveryOpts,
            ...classicOpts,
          }),
        {
          ...deliveryOpts,
          replyMarkup: combinedMarkup,
          label: 'deletedBatchClassic',
          markdownFallback,
          buildMarkdownPayload,
        }
      )
    );
  };

  let reportRes;
  try {
    reportRes = await deliverWithRichMedia({
      ownerChatId,
      peerChatId,
      sourceType: 'batch_delete',
      items: batchMediaMode === 'text_only' ? [] : unifiedMediaItems,
      mode: batchMediaMode,
      budget: options.mediaChunkBudget,
      disableNotification: Boolean(options.disableNotification),
      sendReport,
    });
  } catch (err) {
    await safeDeleteExport(exportRow?.id);
    throw err;
  }

  if (exportRow && (!reportRes?.ok || reportRes?.deliveredAsMarkdown)) {
    await safeDeleteExport(exportRow.id);
  }

  // Safeguard 2: roll back claimedRows ONLY when digest delivery itself failed.
  // Once digest succeeds, post-digest media pauses are queued in media_batches.
  if (reportRes?.ok) {
    return {
      deliveredIds: allRowIds,
      failedIds: [],
      deliveredAsMarkdown: Boolean(reportRes.deliveredAsMarkdown),
    };
  }
  return {
    deliveredIds: [],
    failedIds: allRowIds,
    deliveredAsMarkdown: false,
  };
}
