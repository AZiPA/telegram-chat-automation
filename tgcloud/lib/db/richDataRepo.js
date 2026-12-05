import { db } from 'sdk';
import { eq, inArray } from 'sdk/db';
import { richMessageData } from '../../schema.js';

/**
 * Builds the deterministic primary key `${connId}:${chatId}:${msgId}` for `rich_message_data`.
 *
 * @param {string} connectionId
 * @param {number} chatId
 * @param {number} messageId
 * @returns {string}
 */
export function makeRichDataId(connectionId, chatId, messageId) {
  return `${String(connectionId)}:${String(chatId)}:${String(messageId)}`;
}

/**
 * Inserts or updates a `rich_message_data` row for an archived or edited Rich Message.
 *
 * @param {{
 *   connectionId: string,
 *   chatId: number,
 *   messageId: number,
 *   rawRich: object,
 *   mediaItems: Array<object>,
 *   mediaFingerprint: string,
 *   createdAt?: Date,
 * }} params
 * @returns {Promise<void>}
 */
export async function upsertRichMessageData({
  connectionId,
  chatId,
  messageId,
  rawRich,
  mediaItems,
  mediaFingerprint,
  createdAt = new Date(),
}) {
  const id = makeRichDataId(connectionId, chatId, messageId);
  const safeRawRich = rawRich && typeof rawRich === 'object' ? rawRich : {};
  const safeItems = Array.isArray(mediaItems) ? mediaItems : [];
  const safeFp = typeof mediaFingerprint === 'string' ? mediaFingerprint : '';

  await db
    .insert(richMessageData)
    .values({
      id,
      chatId,
      messageId,
      rawRich: safeRawRich,
      mediaItems: safeItems,
      mediaFingerprint: safeFp,
      createdAt,
    })
    .onConflictDoUpdate({
      target: richMessageData.id,
      set: {
        rawRich: safeRawRich,
        mediaItems: safeItems,
        mediaFingerprint: safeFp,
      },
    })
    .run();
}

/**
 * Fetches a single `rich_message_data` row by `(connectionId, chatId, messageId)`.
 *
 * @param {string} connectionId
 * @param {number} chatId
 * @param {number} messageId
 * @returns {Promise<object|null>}
 */
export async function findRichMessageData(connectionId, chatId, messageId) {
  const id = makeRichDataId(connectionId, chatId, messageId);
  return await db
    .select()
    .from(richMessageData)
    .where(eq(richMessageData.id, id))
    .get();
}

/**
 * Fetches multiple `rich_message_data` rows for a chat in one query, keyed by `messageId`.
 *
 * @param {string} connectionId
 * @param {number} chatId
 * @param {number[]} messageIds
 * @returns {Promise<Map<number, object>>}
 */
export async function findRichMessageDataByIds(connectionId, chatId, messageIds) {
  const result = new Map();
  if (!Array.isArray(messageIds) || messageIds.length === 0) return result;

  const uniqueMsgIds = [...new Set(messageIds.filter((n) => typeof n === 'number'))];
  if (uniqueMsgIds.length === 0) return result;

  const ids = uniqueMsgIds.map((msgId) => makeRichDataId(connectionId, chatId, msgId));
  const condition =
    ids.length === 1 ? eq(richMessageData.id, ids[0]) : inArray(richMessageData.id, ids);
  const rows = await db.select().from(richMessageData).where(condition).all();

  for (const row of rows) {
    result.set(row.messageId, row);
  }
  return result;
}
