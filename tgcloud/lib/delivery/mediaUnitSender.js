import { api } from 'sdk';
import { MAX_CAPTION_LENGTH, MAX_TEXT_LENGTH } from '../config.js';
import {
  buildNotificationParams,
  buildReplyParams,
  buildThreadParams,
  isDeletedTopicError,
  safeCall,
  sendTextSafely,
} from './client.js';

const MAX_ALBUM_ITEMS = 10;

const MEDIA_SEND_MAP = {
  photo: { method: 'sendPhoto', field: 'photo', caption: true, spoiler: true, family: 'visual' },
  video: { method: 'sendVideo', field: 'video', caption: true, spoiler: true, family: 'visual' },
  animation: { method: 'sendAnimation', field: 'animation', caption: true, spoiler: true, family: null },
  audio: { method: 'sendAudio', field: 'audio', caption: true, spoiler: false, family: 'audio' },
  voice: { method: 'sendVoice', field: 'voice', caption: true, spoiler: false, family: null },
  document: { method: 'sendDocument', field: 'document', caption: true, spoiler: false, family: 'document' },
  video_note: { method: 'sendVideoNote', field: 'video_note', caption: false, spoiler: false, family: null },
  sticker: { method: 'sendSticker', field: 'sticker', caption: false, spoiler: false, family: null },
};

function getGroupFamily(item) {
  return item?.groupKey && item?.fileId ? MEDIA_SEND_MAP[item.mediaType]?.family ?? null : null;
}

/** Plans the next unit at `cursor`: a 2–10 item `sendMediaGroup` sharing `groupKey`, or a single item. */
export function planNextMediaUnit(items, cursor) {
  const first = items[cursor];
  const family = getGroupFamily(first);
  if (family) {
    const group = [first];
    const limit = Math.min(items.length, cursor + MAX_ALBUM_ITEMS);
    for (let i = cursor + 1; i < limit; i += 1) {
      if (items[i]?.groupKey !== first.groupKey || getGroupFamily(items[i]) !== family) break;
      group.push(items[i]);
    }
    if (group.length >= 2) return { kind: 'group', items: group, nextCursor: cursor + group.length };
  }
  return { kind: 'single', item: first, nextCursor: cursor + 1 };
}

function formatItemCaption(item, totalItems) {
  if (Array.isArray(item.captionEntities) && item.captionEntities.length > 0) {
    return { text: typeof item.caption === 'string' ? item.caption : '', entities: item.captionEntities };
  }
  const idxTag = typeof item.index === 'number' ? `[#${item.index}]` : '';
  const label = typeof item.labelPrefix === 'string' && item.labelPrefix.length > 0 ? item.labelPrefix : '';
  const rawCap = typeof item.caption === 'string' ? item.caption.trim() : '';

  if (label) {
    const prefix = idxTag ? `${label} ${idxTag}` : label;
    return { text: rawCap ? `${prefix}\n${rawCap}` : prefix, entities: null };
  }
  if (rawCap) return { text: idxTag ? `${idxTag} ${rawCap}` : rawCap, entities: null };
  if (idxTag && totalItems > 1) return { text: idxTag, entities: null };
  return { text: '', entities: null };
}

function buildBaseDeliveryParams(chatId, replyToMessageId, deliveryOpts) {
  return {
    chat_id: chatId,
    ...buildThreadParams(deliveryOpts.messageThreadId),
    ...buildNotificationParams(deliveryOpts.disableNotification),
    ...buildReplyParams(replyToMessageId),
  };
}

async function sendCompanionText(chatId, text, entities, replyToMessageId, deliveryOpts) {
  if (!text) return;
  await sendTextSafely(chatId, text, {
    replyToMessageId,
    messageThreadId: deliveryOpts.messageThreadId,
    disableNotification: Boolean(deliveryOpts.disableNotification),
    entities: text.length <= MAX_TEXT_LENGTH ? entities ?? undefined : undefined,
  });
}

async function sendMapItem(chatId, item, deliveryOpts) {
  if (!Number.isFinite(item?.latitude) || !Number.isFinite(item?.longitude)) {
    return { status: 'skipped', apiCalls: 0 };
  }
  const rethrowTopicError = Boolean(deliveryOpts.rethrowTopicError);
  try {
    const sent = await safeCall(
      () =>
        api.sendLocation({
          ...buildBaseDeliveryParams(chatId, deliveryOpts.replyToMessageId, deliveryOpts),
          latitude: item.latitude,
          longitude: item.longitude,
        }),
      'mediaChunkLocation',
      { rethrowBadRequest: true, rethrowTopicError }
    );
    if (!sent) return { status: 'transient_error', apiCalls: 1 };
    if (item.labelPrefix) {
      const tag = typeof item.index === 'number' ? ` [Map #${item.index}]` : ' [Map]';
      const note = item.caption ? `${item.labelPrefix}${tag}\n${item.caption}` : `${item.labelPrefix}${tag}`;
      await sendCompanionText(chatId, note, null, sent.message_id ?? deliveryOpts.replyToMessageId, deliveryOpts);
    }
    return { status: 'sent', apiCalls: 1 };
  } catch (err) {
    if (rethrowTopicError && isDeletedTopicError(err)) throw err;
    console.warn('[mediaChunkLocation] Skipping invalid location:', err?.description ?? err?.message);
    return { status: 'skipped', apiCalls: 1 };
  }
}

async function sendSingleItem(chatId, item, totalItems, deliveryOpts) {
  if (!item || typeof item !== 'object') return { status: 'skipped', apiCalls: 0 };
  if (item.mediaType === 'map') return await sendMapItem(chatId, item, deliveryOpts);

  const cfg = MEDIA_SEND_MAP[item.mediaType];
  if (!cfg || !item.fileId) return { status: 'skipped', apiCalls: 0 };

  const rethrowTopicError = Boolean(deliveryOpts.rethrowTopicError);
  let replyTargetId = deliveryOpts.replyToMessageId;
  let labelSent = false;
  if (!cfg.caption && item.labelPrefix) {
    const tag = typeof item.index === 'number' ? ` [#${item.index}]` : '';
    const labelRes = await sendTextSafely(chatId, `${item.labelPrefix}${tag}`, {
      replyToMessageId: replyTargetId,
      messageThreadId: deliveryOpts.messageThreadId,
      disableNotification: Boolean(deliveryOpts.disableNotification),
      rethrowTopicError,
    });
    if (labelRes.ok) labelSent = true;
    if (labelRes.message?.message_id) replyTargetId = labelRes.message.message_id;
  }

  const cap = cfg.caption ? formatItemCaption(item, totalItems) : { text: '', entities: null };
  const captionTooLong = cap.text.length > MAX_CAPTION_LENGTH;
  const params = {
    ...buildBaseDeliveryParams(chatId, replyTargetId, deliveryOpts),
    [cfg.field]: item.fileId,
  };
  if (cfg.caption && cap.text.length > 0 && !captionTooLong) {
    params.caption = cap.text;
    if (Array.isArray(cap.entities) && cap.entities.length > 0) params.caption_entities = cap.entities;
  }
  if (cfg.spoiler && item.hasSpoiler === true) params.has_spoiler = true;

  const canRethrowTopic = rethrowTopicError && !labelSent;
  try {
    const sent = await safeCall(() => api[cfg.method](params), `mediaChunk:${cfg.method}`, {
      rethrowBadRequest: true,
      rethrowTopicError: canRethrowTopic,
    });
    if (!sent) return { status: 'transient_error', apiCalls: 1 };
    if (cfg.caption && captionTooLong) {
      await sendCompanionText(chatId, cap.text, cap.entities, sent.message_id ?? replyTargetId, deliveryOpts);
    }
    return { status: 'sent', apiCalls: 1 };
  } catch (err) {
    if (canRethrowTopic && isDeletedTopicError(err)) throw err;
    console.warn(`[mediaChunk:${cfg.method}] Skipping unrecoverable media:`, err?.description ?? err?.message);
    return { status: 'skipped', apiCalls: 1 };
  }
}

function buildMediaGroupItems(groupItems, totalItems) {
  const overflowCaptions = [];
  const media = groupItems.map((item) => {
    const cfg = MEDIA_SEND_MAP[item.mediaType];
    const entry = { type: item.mediaType, media: item.fileId };
    if (cfg?.spoiler && item.hasSpoiler === true) entry.has_spoiler = true;
    const cap = formatItemCaption(item, totalItems);
    if (cap.text.length > 0 && cap.text.length <= MAX_CAPTION_LENGTH) {
      entry.caption = cap.text;
      if (Array.isArray(cap.entities) && cap.entities.length > 0) entry.caption_entities = cap.entities;
    } else if (cap.text.length > MAX_CAPTION_LENGTH) {
      overflowCaptions.push(cap);
    }
    return entry;
  });
  return { media, overflowCaptions };
}

/** Sends a planned single or `sendMediaGroup` unit with API-call accounting, 400→single fallback, and 429 pause. */
export async function sendPlannedMediaUnit(chatId, unit, totalItems, remainingBudget, deliveryOpts) {
  if (unit.kind === 'single') {
    const res = await sendSingleItem(chatId, unit.item, totalItems, deliveryOpts);
    if (res.status === 'transient_error') {
      return { status: 'paused', deliveredCount: 0, skippedCount: 0, consumedItems: 0, apiCalls: res.apiCalls };
    }
    return {
      status: 'ok',
      deliveredCount: res.status === 'sent' ? 1 : 0,
      skippedCount: res.status === 'skipped' ? 1 : 0,
      consumedItems: 1,
      apiCalls: res.apiCalls,
    };
  }

  const rethrowTopicError = Boolean(deliveryOpts.rethrowTopicError);
  const { media, overflowCaptions } = buildMediaGroupItems(unit.items, totalItems);
  try {
    const sentGroup = await safeCall(
      () =>
        api.sendMediaGroup({
          ...buildBaseDeliveryParams(chatId, deliveryOpts.replyToMessageId, deliveryOpts),
          media,
        }),
      'mediaChunkGroup',
      { rethrowBadRequest: true, rethrowTopicError }
    );
    if (!sentGroup) {
      return { status: 'paused', deliveredCount: 0, skippedCount: 0, consumedItems: 0, apiCalls: 1 };
    }
    const groupReplyId = sentGroup[0]?.message_id ?? deliveryOpts.replyToMessageId;
    for (const extraCap of overflowCaptions) {
      await sendCompanionText(chatId, extraCap.text, extraCap.entities, groupReplyId, deliveryOpts);
    }
    return { status: 'ok', deliveredCount: unit.items.length, skippedCount: 0, consumedItems: unit.items.length, apiCalls: 1 };
  } catch (err) {
    if (rethrowTopicError && isDeletedTopicError(err)) throw err;
    console.warn('[mediaChunkGroup] 400 album error; falling back to single sends:', err?.description ?? err?.message);
    let deliveredCount = 0;
    let skippedCount = 0;
    let consumedItems = 0;
    let apiCalls = 1;

    for (const item of unit.items) {
      if (apiCalls >= remainingBudget) {
        return { status: 'paused', deliveredCount, skippedCount, consumedItems, apiCalls };
      }
      const res = await sendSingleItem(chatId, item, totalItems, {
        ...deliveryOpts,
        rethrowTopicError: rethrowTopicError && consumedItems === 0,
      });
      apiCalls += res.apiCalls;
      if (res.status === 'transient_error') {
        return { status: 'paused', deliveredCount, skippedCount, consumedItems, apiCalls };
      }
      consumedItems += 1;
      if (res.status === 'sent') deliveredCount += 1;
      else skippedCount += 1;
    }
    return { status: 'ok', deliveredCount, skippedCount, consumedItems, apiCalls };
  }
}
