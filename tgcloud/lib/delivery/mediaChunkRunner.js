import {
  advanceMediaBatchCursor,
  createMediaBatch,
  deleteMediaBatch,
  findMediaBatch,
  isMediaBatchExpired,
  rollbackMediaBatchCursor,
} from '../db/mediaBatchRepo.js';
import { getSetting } from '../settings/service.js';
import { sendHtmlMessage } from './client.js';
import { answerCallbackQuery, editMessageReplyMarkup, editMessageText } from './interactiveClient.js';
import { planNextMediaUnit, sendPlannedMediaUnit } from './mediaUnitSender.js';

export const MEDIA_CHUNK_CALLBACK_PREFIX = 'mc:';

const BATCH_ID_RE = /^[A-Za-z0-9_-]{1,20}$/;
const DEFAULT_MEDIA_CHUNK_BUDGET = 10;
const CONTROL_MSG_PLAIN_PREFIX = '📦 Additional media queued';
const CONTROL_MSG_HTML = '📦 <b>Additional media queued</b>';
const inFlightBatchIds = new Set();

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

/** Builds an inline keyboard button for `mc:<batchId>` (`on_demand`, `initial_retry`, or `next`). */
export function buildMediaChunkMarkup(batchId, count, kind = 'next') {
  const text =
    kind === 'on_demand'
      ? `📥 Send ${count} media`
      : kind === 'initial_retry'
        ? `📥 Send media (${count} remaining)`
        : `📥 Send next chunk (${count} remaining)`;
  return {
    inline_keyboard: [[{ text, callback_data: `${MEDIA_CHUNK_CALLBACK_PREFIX}${batchId}` }]],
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

/** Orchestrates report delivery with `native` / `on_demand` / `text_only` rich media delivery. */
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
  if (safeItems.length === 0 || mode === 'text_only') return await sendReport(undefined);

  if (mode === 'on_demand') {
    const batch = await createMediaBatch({ peerChatId, topicId: null, sourceType, items: safeItems, cursor: 0 });
    const reportRes = await sendReport(buildMediaChunkMarkup(batch.id, safeItems.length, 'on_demand'));
    if (!reportRes?.ok) await deleteMediaBatch(batch.id);
    return reportRes;
  }

  const reportRes = await sendReport(undefined);
  if (!reportRes?.ok) return reportRes;

  const rawMsgThread = reportRes.message?.message_thread_id;
  const threadId =
    reportRes.threadId ?? (typeof rawMsgThread === 'number' && rawMsgThread !== 0 ? rawMsgThread : undefined);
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
    await sendHtmlMessage(ownerChatId, CONTROL_MSG_HTML, {
      label: 'mediaChunkControl',
      messageThreadId: threadId,
      replyToMessageId,
      disableNotification: silent,
      replyMarkup: buildMediaChunkMarkup(batch.id, remaining, cursor === 0 ? 'initial_retry' : 'next'),
    });
  }

  return reportRes;
}

async function finishCompletedBatchMessage(chatId, messageId, isControlMsg) {
  if (isControlMsg) {
    const editRes = await editMessageText(chatId, messageId, '✅ <b>All media sent.</b>', {
      replyMarkup: { inline_keyboard: [] },
      label: 'mediaChunkDoneText',
    });
    if (editRes.ok) return;
  }
  await editMessageReplyMarkup(chatId, messageId, { inline_keyboard: [] }, { label: 'mediaChunkDoneClear' });
}

async function runBatchChunkLoop(batchId, chatId, messageId, threadId, items, startCursor, budget) {
  let cursor = startCursor;
  let apiCallsUsed = 0;

  while (cursor < items.length && apiCallsUsed < budget) {
    const unit = planNextMediaUnit(items, cursor);
    const claimed = await advanceMediaBatchCursor(batchId, cursor, unit.nextCursor);
    if (!claimed) return { cursor, casLost: true };

    const res = await sendPlannedMediaUnit(chatId, unit, items.length, budget - apiCallsUsed, {
      messageThreadId: threadId,
      replyToMessageId: messageId,
      disableNotification: true,
    });
    apiCallsUsed += res.apiCalls;

    const actualNextCursor = cursor + res.consumedItems;
    if (actualNextCursor < unit.nextCursor) {
      await rollbackMediaBatchCursor(batchId, unit.nextCursor, actualNextCursor);
    }
    cursor = actualNextCursor;
    if (res.status === 'paused') break;
  }
  return { cursor, casLost: false };
}

/** Handles `mc:<batchId>` callbacks using `query.message.message_thread_id` directly with early answer & CAS safety. */
export async function handleMediaChunkCallback(query, _ownerId, routeCtx = {}) {
  const answerOnce = async (opts) => {
    routeCtx?.markAnswered?.();
    await answerCallbackQuery(query?.id, opts);
  };

  const data = typeof query?.data === 'string' ? query.data : '';
  const batchId = data.startsWith(MEDIA_CHUNK_CALLBACK_PREFIX) ? data.slice(MEDIA_CHUNK_CALLBACK_PREFIX.length) : '';
  if (!BATCH_ID_RE.test(batchId)) {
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
    const threadId = typeof msg.message_thread_id === 'number' && msg.message_thread_id !== 0 ? msg.message_thread_id : undefined;
    const isControlMsg = typeof msg.text === 'string' && msg.text.startsWith(CONTROL_MSG_PLAIN_PREFIX);

    const batch = await findMediaBatch(batchId);
    if (!batch || isMediaBatchExpired(batch)) {
      if (batch) await deleteMediaBatch(batchId);
      await editMessageReplyMarkup(chatId, messageId, { inline_keyboard: [] }, { label: 'mediaChunkExpiredClear' });
      await answerOnce({ text: 'This media batch has expired.' });
      return;
    }

    const items = Array.isArray(batch.items) ? batch.items : [];
    const startCursor = Number.isInteger(batch.cursor) && batch.cursor >= 0 ? batch.cursor : 0;
    if (startCursor >= items.length) {
      await deleteMediaBatch(batchId);
      await finishCompletedBatchMessage(chatId, messageId, isControlMsg);
      await answerOnce({ text: 'All media sent' });
      return;
    }

    await answerOnce({ text: 'Sending media chunk...' });

    const budget = await resolveMediaChunkBudget();
    const { cursor, casLost } = await runBatchChunkLoop(batchId, chatId, messageId, threadId, items, startCursor, budget);
    if (casLost) return;

    if (cursor >= items.length) {
      await deleteMediaBatch(batchId);
      await finishCompletedBatchMessage(chatId, messageId, isControlMsg);
    } else {
      await editMessageReplyMarkup(chatId, messageId, buildMediaChunkMarkup(batchId, items.length - cursor, 'next'), {
        label: 'mediaChunkNextMarkup',
      });
    }
  } finally {
    inFlightBatchIds.delete(batchId);
  }
}
