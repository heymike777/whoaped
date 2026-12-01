import type { Filter } from 'mongodb';
import type { TelegramChatDocument } from '../db.js';

/** Match the partial index's string predicate as well as the owner. */
export function telegramChatOwnerFilter(userId: string): Filter<TelegramChatDocument> {
  return { userId: { $eq: userId, $type: 'string' } };
}
