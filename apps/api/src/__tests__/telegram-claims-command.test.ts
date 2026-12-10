import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ start: vi.fn(), action: vi.fn(), telegramCall: vi.fn().mockResolvedValue({}) }));
vi.mock('../services/telegram-claim-fund.js', () => ({
  CLAIM_FUND_BUTTON: { text: 'Check all wallets on claim.fund', callback_data: 'claims' },
  telegramClaimScans: { start: mocks.start, action: mocks.action },
}));
vi.mock('../services/telegram-api.js', async importOriginal => ({
  ...await importOriginal<typeof import('../services/telegram-api.js')>(), telegramCall: mocks.telegramCall,
}));
vi.mock('../db.js', () => ({
  collections: async () => ({
    telegramChats: { findOne: async () => ({ userId: 'old-owner', createdAt: new Date() }), updateOne: async () => ({ matchedCount: 1 }) },
    wallets: { find: () => ({ sort: () => ({ skip: () => ({ limit: () => ({ toArray: async () => [
      { _id: 'wallet', name: 'Wallet', address: '11111111111111111111111111111111' },
    ] }) }) }) }) },
  }),
}));
vi.mock('../services/accounts.js', async importOriginal => ({
  ...await importOriginal<typeof import('../services/accounts.js')>(),
  canonicalAccountId: async () => 'current-owner', withAccountMutation: async () => undefined,
}));

import { handleTelegramUpdate } from '../services/telegram.js';

afterEach(() => vi.clearAllMocks());

it('shows the Wallets button and starts a scan from the linked account via button or slash command', async () => {
  const chat = { id: 123, type: 'private' };
  await handleTelegramUpdate({ update_id: 1, message: { text: '/wallets', chat, from: { id: 123 } } });
  expect(mocks.telegramCall).toHaveBeenCalledWith('sendMessage', expect.objectContaining({
    reply_markup: { inline_keyboard: expect.arrayContaining([[{ text: 'Check all wallets on claim.fund', callback_data: 'claims' }]]) },
  }));
  await handleTelegramUpdate({ update_id: 2, callback_query: { id: 'click', data: 'claims', from: { id: 123 }, message: { chat } } });
  await handleTelegramUpdate({ update_id: 3, message: { text: '/claims', chat, from: { id: 123 } } });
  await handleTelegramUpdate({ update_id: 4, message: { text: '/claims', chat: { id: -10, type: 'group' }, from: { id: 123 } } });
  expect(mocks.start).toHaveBeenCalledTimes(2);
  expect(mocks.start).toHaveBeenNthCalledWith(1, expect.anything(), '123', 'current-owner', expect.any(Function));
  expect(mocks.start).toHaveBeenNthCalledWith(2, expect.anything(), '123', 'current-owner', expect.any(Function));
});
