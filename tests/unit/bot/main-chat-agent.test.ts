import { describe, expect, it } from 'vitest';
import { isMainChat } from '../../../src/bot/channel.js';

describe('main chat detection', () => {
  it('treats the p2p DM with the bot as the main chat', () => {
    expect(isMainChat({ chatType: 'p2p', chatId: 'oc_dm' }, undefined)).toBe(true);
  });

  it('treats the legacy attach hub chat as the main chat', () => {
    expect(isMainChat({ chatType: 'group', chatId: 'oc_hub' }, 'oc_hub')).toBe(true);
  });

  it('leaves other chats alone', () => {
    expect(isMainChat({ chatType: 'group', chatId: 'oc_other' }, 'oc_hub')).toBe(false);
    expect(isMainChat({ chatType: 'group', chatId: 'oc_other' }, undefined)).toBe(false);
  });
});
