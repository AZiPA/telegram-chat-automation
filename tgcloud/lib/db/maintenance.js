import { db } from 'sdk';
import { lt } from 'sdk/db';
import { mediaBatches, messages, rawUpdates, richMessageData } from '../../schema.js';
import {
  DEBUG_RAW_UPDATES,
  RAW_UPDATES_RETENTION_DAYS,
  RETENTION_DAYS,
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
 * Deletes expired archived messages, raw debug updates, media batches, and rich
 * message metadata based on configured retention windows and expiry timestamps.
 *
 * @returns {Promise<void>}
 */
export async function pruneOldRecords() {
  try {
    const now = new Date();
    const nowMs = now.getTime();
    const msgCutoff = new Date(nowMs - RETENTION_DAYS * 86400_000);
    const rawCutoff = new Date(nowMs - RAW_UPDATES_RETENTION_DAYS * 86400_000);
    await db.delete(messages).where(lt(messages.createdAt, msgCutoff)).run();
    await db.delete(rawUpdates).where(lt(rawUpdates.createdAt, rawCutoff)).run();
    await db.delete(mediaBatches).where(lt(mediaBatches.expiresAt, now)).run();
    await db.delete(richMessageData).where(lt(richMessageData.createdAt, msgCutoff)).run();
  } catch (err) {
    console.error('pruneOldRecords failed:', err);
  }
}

