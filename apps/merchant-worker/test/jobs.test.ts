import { describe, expect, it } from 'vitest';
import {
  isLoopbackHttpUrl,
  notificationMessageId,
} from '../src/jobs.service.js';

describe('M4 worker destination and notification identity', () => {
  it.each([
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://[::1]:3000',
  ])('allows local internal API URL %s', (url) => {
    expect(isLoopbackHttpUrl(url)).toBe(true);
  });

  it.each([
    'https://localhost:3000',
    'http://merchant-api:3000',
    'http://127.0.0.1.evil.test:3000',
    'http://user:secret@127.0.0.1:3000',
    'not a URL',
  ])('rejects non-loopback or ambiguous API URL %s', (url) => {
    expect(isLoopbackHttpUrl(url)).toBe(false);
  });

  it('keeps the same Message-ID for retries of one notification identity', () => {
    expect(notificationMessageId('2aeb34d8-5a17-45ed-81c6-92acaea6766f')).toBe(
      '<2aeb34d8-5a17-45ed-81c6-92acaea6766f@mec.local>',
    );
  });
});
