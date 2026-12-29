import { describe, expect, it } from 'vitest';

import { acceptedLine, readyMessage, roughly } from './words.js';

describe('roughly', () => {
  it.each([
    [12, '15 минут'],
    [48, '50 минут'],
    [60, 'час'],
    [72, 'час'],
    [84, '1,5 часа'],
    [120, '2 часа'],
    [180, '3 часа'],
    [300, '5 часов'],
    [1260, '21 час'],
  ])('%i minutes: %s', (minutes, words) => expect(roughly(minutes)).toBe(words));
});

describe('messages', () => {
  it('says how many clips came and when the review will come', () => {
    expect(acceptedLine(10, 600)).toBe('Принял 10 роликов. Разбор будет примерно через 2 часа, пришлю сюда.');
    expect(acceptedLine(1, 31.7)).toBe('Принял 1 ролик. Разбор будет примерно через 15 минут, пришлю сюда.');
    // Film of another batch is counted first.
    expect(acceptedLine(3, 480)).toBe('Принял 3 ролика. Разбор будет примерно через 1,5 часа, пришлю сюда.');
    // The film counts, not the clips: one long one, or ten short ones.
    expect(acceptedLine(1, 300)).toBe('Принял 1 ролик. Разбор будет примерно через час, пришлю сюда.');
    expect(acceptedLine(10, 100)).toBe('Принял 10 роликов. Разбор будет примерно через 25 минут, пришлю сюда.');
  });

  it('tells the trainer the batch, and what was typed with it', () => {
    expect(readyMessage('2026-12-29-101500', '')).toBe('Ролики готовы: партия 2026-12-29-101500');
    expect(readyMessage('2026-12-29-101500', 'посмотри темп')).toBe(
      'Ролики готовы: партия 2026-12-29-101500\nБоец написал вместе с роликами: «посмотри темп»',
    );
  });
});
