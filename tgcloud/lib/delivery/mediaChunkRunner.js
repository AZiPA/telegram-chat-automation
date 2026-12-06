import {
  advanceMediaBatchCursor,
  createMediaBatch,
  deleteMediaBatch,
  findMediaBatch,
  isMediaBatchExpired,
  rollbackMediaBatchCursor,
} from '../db/mediaBatchRepo.js';
import { getSetting } from '../settings/service.js';
import { isDeletedTopicError, sendHtmlMessage } from './client.js';
import {
  answerCallbackQuery,
  editMessageReplyMarkup,
  editMessageText,
  extractValidTopicThreadId,
  patchInlineKeyboardByPrefix,
} from './interactiveClient.js';
import { planNextMediaUnit, sendPlannedMediaUnit } from './mediaUnitSender.js';

export const MEDIA_CHUNK_CALLBACK_PREFIX = 'mc:';

const BATCH_ID_RE = /^[A-Za-z0-9_-]{1,20}$/;
const DEFAULT_MEDIA_CHUNK_BUDGET = 10;
const CONTROL_MSG_PLAIN_PREFIX = '📦 Additional media queued';
const CONTROL_MSG_HTML = '📦 <b>Additional media queued</b>';
const CONTROL_MSG_PAUSED_HTML = `${CONTROL_MSG_HTML}\n⚠️ Delivery paused — tap again to retry.`;
const inFlightBatchIds = new Set();

function resolveCallbackThreadId(msg, batch) {
  const msgThreadId = extractValidTopicThreadId(msg);
  if (msgThreadId !== undefined) return msgThreadId;
  const batchTopicId = batch?.topicId;
  return typeof batchTopicId === 'number' && batchTopicId !== 0 ? batchTopicId : undefined;
}

/**
 * Normalizes both `richIncomingMedia` (`'native' | 'on_demand' | 'text_only'`) and
 * `batchMediaMode` (`'auto_chunk' | 'button_only' | 'text_only'`) into runner modes.
 *
 * @param {string|undefined|null} mode
 * @returns {'native'|'on_demand'|'text_only'}
 */
export function normalizeDeliveryMode(mode) {
  if (mode === 'text_only') return 'text_only';
  if (mode === 'on_demand' || mode === 'button_only') return 'on_demand';
  return 'native';
}

function describeTimestampType(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (value instanceof Date || (typeof value === 'object' && typeof value.getTime === 'function')) {
    return 'Date';
  }
  return typeof value;
}

async function safeRollbackCursor(batchId, claimedCursor, previousCursor, reason) {
  try {
    const rolledBack = await rollbackMediaBatchCursor(batchId, claimedCursor, previousCursor);
    if (!rolledBack) {
      console.warn('[mediaChunk] Cursor rollback did not match claimed cursor', {
        batchId,
        claimedCursor,
        previousCursor,
        reason,
      });
    }
    return rolledBack;
  } catch (err) {
    console.error('[mediaChunk] Cursor rollback failed', {
      batchId,
      claimedCursor,
      previousCursor,
      reason,
      name: err?.name ?? 'Error',
      code: err?.code ?? null,
    });
    return false;
  }
}

function normalizeBudget(value) {
  const num = Number(value);
  return Number.isInteger(num) && num > 0 ? num : DEFAULT_MEDIA_CHUNK_BUDGET;
}

async function resolveMediaChunkBudget(explicitBudget) {
  if (Number.isInteger(explicitBudget) && explicitBudget > 0) return explicitBudget;
  try {
    return normalizeBudget(await getSetting('mediaChunkBudget'));
  } catch {
    return DEFAULT_MEDIA_CHUNK_BUDGET;
  }
}

function buildMediaChunkButton(batchId, count, kind = 'next') {
  const text =
    kind === 'on_demand'
      ? `📥 Send ${count} media`
      : kind === 'initial_retry'
        ? `📥 Send media (${count} remaining)`
        : `📥 Send next chunk (${count} remaining)`;
  return { text, callback_data: `${MEDIA_CHUNK_CALLBACK_PREFIX}${batchId}` };
}

/** Builds an inline keyboard button for `mc:<batchId>` (`on_demand`, `initial_retry`, or `next`). */
export function buildMediaChunkMarkup(batchId, count, kind = 'next') {
  return {
    inline_keyboard: [[buildMediaChunkButton(batchId, count, kind)]],
  };
}

/** Converts a `diffRichMediaItems` result into labeled, group-isolated removed + added `MediaItem[]`. */
export function buildEditDiffMediaItems(diff) {
  if (!diff?.changed) return [];
  const labelWith = (items, labelPrefix, groupPrefix) =>
    (items ?? []).map((item) => ({
      ...item,
      labelPrefix,
      groupKey: item.groupKey ? `${groupPrefix}:${item.groupKey}` : null,
    }));
  return [
    ...labelWith(diff.removed, '🔴 Removed', 'removed'),
    ...labelWith(diff.added, '🟢 Added', 'added'),
  ];
}

/** Orchestrates report delivery with `native`/`auto_chunk`, `on_demand`/`button_only`, or `text_only` media delivery. */
export async function deliverWithRichMedia({
  ownerChatId,
  peerChatId,
  sourceType,
  items,
  mode = 'native',
  budget,
  disableNotification = false,
  sendReport,
}) {
  const safeItems = Array.isArray(items) ? items : [];
  const normalizedMode = normalizeDeliveryMode(mode);
  if (safeItems.length === 0 || normalizedMode === 'text_only') return await sendReport(undefined);

  if (normalizedMode === 'on_demand') {
    const batch = await createMediaBatch({ peerChatId, topicId: null, sourceType, items: safeItems, cursor: 0 });
    const reportRes = await sendReport(buildMediaChunkMarkup(batch.id, safeItems.length, 'on_demand'));
    if (!reportRes?.ok) await deleteMediaBatch(batch.id);
    return reportRes;
  }

  const reportRes = await sendReport(undefined);
  if (!reportRes?.ok) return reportRes;

  const resolvedReportThread =
    typeof reportRes.threadId === 'number' && reportRes.threadId !== 0
      ? reportRes.threadId
      : undefined;
  const threadId = resolvedReportThread ?? extractValidTopicThreadId(reportRes.message);
  const replyToMessageId = reportRes.message?.message_id;
  const effectiveBudget = await resolveMediaChunkBudget(budget);
  const silent = Boolean(disableNotification);

  let cursor = 0;
  let apiCallsUsed = 0;
  while (cursor < safeItems.length && apiCallsUsed < effectiveBudget) {
    const unit = planNextMediaUnit(safeItems, cursor);
    const res = await sendPlannedMediaUnit(ownerChatId, unit, safeItems.length, effectiveBudget - apiCallsUsed, {
      messageThreadId: threadId,
      replyToMessageId,
      disableNotification: silent,
    });
    cursor += res.consumedItems;
    apiCallsUsed += res.apiCalls;
    if (res.status === 'paused') break;
  }

  if (cursor < safeItems.length) {
    const batch = await createMediaBatch({
      peerChatId,
      topicId: threadId ?? null,
      sourceType,
      items: safeItems,
      cursor,
    });
    const remaining = safeItems.length - cursor;
    const controlMsg = await sendHtmlMessage(ownerChatId, CONTROL_MSG_HTML, {
      label: 'mediaChunkControl',
      messageThreadId: threadId,
      replyToMessageId,
      disableNotification: silent,
      replyMarkup: buildMediaChunkMarkup(batch.id, remaining, cursor === 0 ? 'initial_retry' : 'next'),
    });
    if (!controlMsg) {
      console.warn('[mediaChunk] Control message send failed; deleting orphan batch', {
        batchId: batch.id,
        remaining,
        hasThreadId: threadId !== undefined,
      });
      await deleteMediaBatch(batch.id);
    }
  }

  return reportRes;
}

async function finishCompletedBatchMessage(chatId, messageId, isControlMsg, existingMarkup) {
  const clearedMarkup = patchInlineKeyboardByPrefix(
    existingMarkup,
    MEDIA_CHUNK_CALLBACK_PREFIX,
    null
  );
  if (isControlMsg) {
    const editRes = await editMessageText(chatId, messageId, '✅ <b>All media sent.</b>', {
      replyMarkup: clearedMarkup,
      label: 'mediaChunkDoneText',
    });
    if (editRes.ok) return;
  }
  await editMessageReplyMarkup(chatId, messageId, clearedMarkup, { label: 'mediaChunkDoneClear' });
}

async function updateRemainingBatchMessage({
  chatId,
  messageId,
  batchId,
  remaining,
  cursor,
  isControlMsg,
  hadExtraControlText,
  pausedWithZeroProgress,
  existingMarkup,
}) {
  const kind = cursor === 0 ? (isControlMsg ? 'initial_retry' : 'on_demand') : 'next';
  const nextBtn = buildMediaChunkButton(batchId, remaining, kind);
  const replyMarkup = patchInlineKeyboardByPrefix(
    existingMarkup,
    MEDIA_CHUNK_CALLBACK_PREFIX,
    nextBtn
  );

  if (pausedWithZeroProgress) {
    if (isControlMsg) {
      const editRes = await editMessageText(chatId, messageId, CONTROL_MSG_PAUSED_HTML, {
        replyMarkup,
        label: 'mediaChunkPausedText',
      });
      if (!editRes.ok) {
        await editMessageReplyMarkup(chatId, messageId, replyMarkup, {
          label: 'mediaChunkPausedMarkup',
        });
      }
    }
    return;
  }

  if (isControlMsg && hadExtraControlText) {
    const editRes = await editMessageText(chatId, messageId, CONTROL_MSG_HTML, {
      replyMarkup,
      label: 'mediaChunkResumeText',
    });
    if (editRes.ok) return;
  }

  await editMessageReplyMarkup(chatId, messageId, replyMarkup, {
    label: 'mediaChunkNextMarkup',
  });
}

async function diagnoseAndHandleCasMiss({
  batchId,
  expectedCursor,
  nextCursor,
  totalItems,
  chatId,
  messageId,
  isControlMsg,
  hadExtraControlText,
  existingMarkup,
  isInitial,
  answerOnce,
}) {
  const current = await findMediaBatch(batchId);
  const meta = {
    batchId,
    stage: isInitial ? 'initial' : 'mid_chunk',
    expectedCursor,
    nextCursor,
    totalItems,
    exists: Boolean(current),
    currentCursor: current?.cursor ?? null,
    expired: current ? isMediaBatchExpired(current) : null,
    expiresAtType: describeTimestampType(current?.expiresAt),
  };

  if (!current || isMediaBatchExpired(current)) {
    console.warn('[mediaChunk] CAS miss: batch missing or expired', meta);
    if (current) await deleteMediaBatch(batchId);
    const clearedMarkup = patchInlineKeyboardByPrefix(
      existingMarkup,
      MEDIA_CHUNK_CALLBACK_PREFIX,
      null
    );
    await editMessageReplyMarkup(chatId, messageId, clearedMarkup, { label: 'mediaChunkExpiredClear' });
    if (isInitial && answerOnce) await answerOnce({ text: 'This media batch has expired.' });
    return;
  }

  if (Number.isInteger(current.cursor) && current.cursor >= totalItems) {
    console.warn('[mediaChunk] CAS miss: batch already completed', meta);
    await deleteMediaBatch(batchId);
    await finishCompletedBatchMessage(chatId, messageId, isControlMsg, existingMarkup);
    if (isInitial && answerOnce) await answerOnce({ text: 'All media sent' });
    return;
  }

  if (current.cursor === expectedCursor) {
    console.error('[mediaChunk] Unexpected CAS miss on matching unexpired cursor', meta);
    if (isInitial && answerOnce) {
      await answerOnce({ text: 'Could not start media chunk. Please try again.' });
    } else {
      await updateRemainingBatchMessage({
        chatId,
        messageId,
        batchId,
        remaining: totalItems - expectedCursor,
        cursor: expectedCursor,
        isControlMsg,
        hadExtraControlText,
        pausedWithZeroProgress: false,
        existingMarkup,
      });
    }
    return;
  }

  console.warn('[mediaChunk] CAS miss: concurrent claim active', meta);
  if (isInitial && answerOnce) await answerOnce({ text: 'Already sending this chunk...' });
}

async function sendUnitWithTopicFallback({
  batchId,
  chatId,
  messageId,
  unit,
  totalItems,
  remainingBudget,
  activeThreadId,
}) {
  const sendOpts = {
    messageThreadId: activeThreadId,
    replyToMessageId: messageId,
    disableNotification: true,
    rethrowTopicError: activeThreadId !== undefined,
  };

  try {
    const res = await sendPlannedMediaUnit(chatId, unit, totalItems, remainingBudget, sendOpts);
    return { res, nextThreadId: activeThreadId };
  } catch (err) {
    if (activeThreadId === undefined || !isDeletedTopicError(err)) throw err;
    console.warn('[mediaChunk] Topic thread rejected; retrying in main chat', {
      batchId,
      threadId: activeThreadId,
      code: err?.code ?? null,
    });
    const res = await sendPlannedMediaUnit(chatId, unit, totalItems, remainingBudget, {
      messageThreadId: undefined,
      replyToMessageId: messageId,
      disableNotification: true,
      rethrowTopicError: false,
    });
    return { res, nextThreadId: undefined };
  }
}

async function runBatchChunkLoop({
  batchId,
  chatId,
  messageId,
  initialThreadId,
  items,
  startCursor,
  firstUnit,
  budget,
  onClaimChange,
}) {
  let cursor = startCursor;
  let apiCallsUsed = 0;
  let deliveredCount = 0;
  let skippedCount = 0;
  let activeThreadId = initialThreadId;
  let preClaimedUnit = firstUnit;

  while (cursor < items.length && apiCallsUsed < budget) {
    let unit;
    if (preClaimedUnit) {
      unit = preClaimedUnit;
      preClaimedUnit = null;
    } else {
      unit = planNextMediaUnit(items, cursor);
      const claimed = await advanceMediaBatchCursor(batchId, cursor, unit.nextCursor);
      if (!claimed) {
        return {
          cursor,
          casLost: true,
          paused: false,
          deliveredCount,
          skippedCount,
          apiCallsUsed,
          failedUnitNextCursor: unit.nextCursor,
        };
      }
      onClaimChange({ from: cursor, to: unit.nextCursor });
    }

    const sent = await sendUnitWithTopicFallback({
      batchId,
      chatId,
      messageId,
      unit,
      totalItems: items.length,
      remainingBudget: budget - apiCallsUsed,
      activeThreadId,
    });
    activeThreadId = sent.nextThreadId;
    const { res } = sent;

    apiCallsUsed += res.apiCalls;
    deliveredCount += res.deliveredCount;
    skippedCount += res.skippedCount;

    const actualNextCursor = cursor + res.consumedItems;
    if (actualNextCursor < unit.nextCursor) {
      await safeRollbackCursor(batchId, unit.nextCursor, actualNextCursor, 'partial_or_paused');
    }
    onClaimChange(null);

    cursor = actualNextCursor;
    if (res.status === 'paused') {
      return {
        cursor,
        casLost: false,
        paused: true,
        deliveredCount,
        skippedCount,
        apiCallsUsed,
        failedUnitNextCursor: null,
      };
    }
  }

  return {
    cursor,
    casLost: false,
    paused: false,
    deliveredCount,
    skippedCount,
    apiCallsUsed,
    failedUnitNextCursor: null,
  };
}

/** Handles `mc:<batchId>` callbacks with claim-first acknowledgement, CAS safety, rollback, and topic fallback. */
export async function handleMediaChunkCallback(query, _ownerId, routeCtx = {}) {
  const answerOnce = async (opts) => {
    routeCtx?.markAnswered?.();
    await answerCallbackQuery(query?.id, opts);
  };

  const data = typeof query?.data === 'string' ? query.data : '';
  const batchId = data.startsWith(MEDIA_CHUNK_CALLBACK_PREFIX) ? data.slice(MEDIA_CHUNK_CALLBACK_PREFIX.length) : '';
  if (!BATCH_ID_RE.test(batchId)) {
    console.warn('[mediaChunk] Invalid batch ID format', { length: batchId.length });
    await answerOnce({ text: 'Media batch unavailable or expired.' });
    return;
  }
  if (inFlightBatchIds.has(batchId)) {
    await answerOnce({ text: 'Already sending this chunk...' });
    return;
  }

  inFlightBatchIds.add(batchId);
  try {
    const msg = query.message;
    const chatId = msg.chat.id;
    const messageId = msg.message_id;
    const existingMarkup = msg.reply_markup;
    const isControlMsg = typeof msg.text === 'string' && msg.text.startsWith(CONTROL_MSG_PLAIN_PREFIX);
    const hadExtraControlText = isControlMsg && msg.text.trim() !== CONTROL_MSG_PLAIN_PREFIX;

    const batch = await findMediaBatch(batchId);
    if (!batch || isMediaBatchExpired(batch)) {
      console.warn('[mediaChunk] Batch unavailable before claim', {
        batchId,
        reason: batch ? 'expired' : 'not_found',
        expiresAtType: describeTimestampType(batch?.expiresAt),
      });
      if (batch) await deleteMediaBatch(batchId);
      const clearedMarkup = patchInlineKeyboardByPrefix(
        existingMarkup,
        MEDIA_CHUNK_CALLBACK_PREFIX,
        null
      );
      await editMessageReplyMarkup(chatId, messageId, clearedMarkup, { label: 'mediaChunkExpiredClear' });
      await answerOnce({ text: 'This media batch has expired.' });
      return;
    }

    if (!Array.isArray(batch.items)) {
      console.error('[mediaChunk] Corrupted batch items shape; preserving row', {
        batchId,
        itemsType: batch.items === null ? 'null' : typeof batch.items,
      });
      await answerOnce({ text: 'Media batch data is invalid.' });
      return;
    }

    const items = batch.items;
    const startCursor = Number.isInteger(batch.cursor) && batch.cursor >= 0 ? batch.cursor : 0;
    if (startCursor >= items.length) {
      console.warn('[mediaChunk] Batch already completed before claim', {
        batchId,
        startCursor,
        totalItems: items.length,
      });
      await deleteMediaBatch(batchId);
      await finishCompletedBatchMessage(chatId, messageId, isControlMsg, existingMarkup);
      await answerOnce({ text: 'All media sent' });
      return;
    }

    const threadId = resolveCallbackThreadId(msg, batch);
    const budget = await resolveMediaChunkBudget();
    const firstUnit = planNextMediaUnit(items, startCursor);
    const firstClaim = await advanceMediaBatchCursor(batchId, startCursor, firstUnit.nextCursor);
    if (!firstClaim) {
      await diagnoseAndHandleCasMiss({
        batchId,
        expectedCursor: startCursor,
        nextCursor: firstUnit.nextCursor,
        totalItems: items.length,
        chatId,
        messageId,
        isControlMsg,
        hadExtraControlText,
        existingMarkup,
        isInitial: true,
        answerOnce,
      });
      return;
    }

    let activeClaim = { from: startCursor, to: firstUnit.nextCursor };
    let loopResult;
    try {
      await answerOnce({ text: 'Sending media chunk...' });
      loopResult = await runBatchChunkLoop({
        batchId,
        chatId,
        messageId,
        initialThreadId: threadId,
        items,
        startCursor,
        firstUnit,
        budget,
        onClaimChange: (claim) => {
          activeClaim = claim;
        },
      });
      activeClaim = null;
    } catch (err) {
      if (activeClaim) {
        await safeRollbackCursor(batchId, activeClaim.to, activeClaim.from, 'unexpected_throw');
        activeClaim = null;
      }
      throw err;
    }

    const { cursor, casLost, paused, deliveredCount, skippedCount, apiCallsUsed } = loopResult;
    if (casLost) {
      await diagnoseAndHandleCasMiss({
        batchId,
        expectedCursor: cursor,
        nextCursor: loopResult.failedUnitNextCursor,
        totalItems: items.length,
        chatId,
        messageId,
        isControlMsg,
        hadExtraControlText,
        existingMarkup,
        isInitial: false,
      });
      return;
    }

    if (cursor >= items.length) {
      await deleteMediaBatch(batchId);
      await finishCompletedBatchMessage(chatId, messageId, isControlMsg, existingMarkup);
      return;
    }

    const totalConsumed = cursor - startCursor;
    const pausedWithZeroProgress = paused && totalConsumed === 0;
    if (paused) {
      console.warn('[mediaChunk] Chunk delivery paused', {
        batchId,
        startCursor,
        cursor,
        totalItems: items.length,
        deliveredCount,
        skippedCount,
        apiCallsUsed,
        zeroProgress: pausedWithZeroProgress,
        hasThreadId: threadId !== undefined,
      });
    }

    await updateRemainingBatchMessage({
      chatId,
      messageId,
      batchId,
      remaining: items.length - cursor,
      cursor,
      isControlMsg,
      hadExtraControlText,
      pausedWithZeroProgress,
      existingMarkup,
    });
  } finally {
    inFlightBatchIds.delete(batchId);
  }
}
