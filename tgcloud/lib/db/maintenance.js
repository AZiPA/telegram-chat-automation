import { db } from 'sdk';
import { sql } from 'sdk/db';
import { mediaBatches, messages, rawUpdates, reportExports, richMessageData } from '../../schema.js';
import {
  DEBUG_RAW_UPDATES,
  RAW_UPDATES_RETENTION_DAYS,
  RETENTION_DAYS,
  toUnixSeconds,
} from '../config.js';

/**
 * Persists a raw Telegram update payload when `DEBUG_RAW_UPDATES` is enabled.
 *
 * @param {string} updateType
 * @param {unknown} payload
 * @returns {Promise<void>}
 */
export async function logRawUpdate(updateType, payload) {
  if (!DEBUG_RAW_UPDATES) return;
  try {
    await db
      .insert(rawUpdates)
      .values({
        updateType,
        payload: payload ?? {},
        createdAt: new Date(),
      })
      .run();
  } catch (err) {
    console.warn(`Failed to log raw update (${updateType}):`, err?.message ?? err);
  }
}

/**
 * Deletes expired archived messages, raw debug updates, media batches, report exports,
 * and rich message metadata based on configured retention windows and expiry timestamps.
 *
 * @returns {Promise<void>}
 */
export async function pruneOldRecords() {
  try {
    const now = new Date();
    const nowMs = now.getTime();
    const nowSec = toUnixSeconds(now);
    const msgCutoffSec = toUnixSeconds(new Date(nowMs - RETENTION_DAYS * 86400_000));
    const rawCutoffSec = toUnixSeconds(new Date(nowMs - RAW_UPDATES_RETENTION_DAYS * 86400_000));
    await db.delete(messages).where(sql`${messages.createdAt} < ${msgCutoffSec}`).run();
    await db.delete(rawUpdates).where(sql`${rawUpdates.createdAt} < ${rawCutoffSec}`).run();
    await db.delete(mediaBatches).where(sql`${mediaBatches.expiresAt} < ${nowSec}`).run();
    await db.delete(reportExports).where(sql`${reportExports.expiresAt} < ${nowSec}`).run();
    await db.delete(richMessageData).where(sql`${richMessageData.createdAt} < ${msgCutoffSec}`).run();
  } catch (err) {
    console.error('pruneOldRecords failed:', err);
  }
}

