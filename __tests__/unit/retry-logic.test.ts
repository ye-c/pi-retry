/**
 * Unit tests for retry logic utilities
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  calculateDelay,
  formatDuration,
  getLastAssistantMessage,
  parseRetryAfterMs,
  RetryState,
  ContinuationState,
  DEFAULT_BACKOFF_CONFIG,
  RATE_LIMIT_BACKOFF_CONFIG,
  type BackoffConfig,
} from '../../src/retry-logic.js';

describe('calculateDelay', () => {
  it('calculates correct delays for attempts 1-5 with default config', () => {
    expect(calculateDelay(1)).toBe(2000);
    expect(calculateDelay(2)).toBe(4000);
    expect(calculateDelay(3)).toBe(8000);
    expect(calculateDelay(4)).toBe(16000);
    expect(calculateDelay(5)).toBe(32000);
  });

  it('caps at max delay (60s) for high attempts', () => {
    expect(calculateDelay(6)).toBe(60000);
    expect(calculateDelay(10)).toBe(60000);
    expect(calculateDelay(100)).toBe(60000);
  });

  it('uses custom config when provided', () => {
    const customConfig: BackoffConfig = {
      baseDelayMs: 1000,
      maxDelayMs: 10000,
      multiplier: 3,
    };
    expect(calculateDelay(1, customConfig)).toBe(1000);
    expect(calculateDelay(2, customConfig)).toBe(3000);
    expect(calculateDelay(3, customConfig)).toBe(9000);
    expect(calculateDelay(4, customConfig)).toBe(10000); // capped
  });

  it('handles attempt 1 as base delay', () => {
    const config: BackoffConfig = {
      baseDelayMs: 5000,
      maxDelayMs: 30000,
      multiplier: 2,
    };
    expect(calculateDelay(1, config)).toBe(5000);
  });

  it('uses rate-limit backoff (20s base delay) for Tencent Cloud TPM error', () => {
    const tencentError = `Error: 429:
 {"type":"rate_limit_error","code":"429003","message":"Token usage exceeds the current model TPM (tokens per minute) limit 2000000. Please reduce the request frequency or contact Tencent Cloud support to request a higher limit.","message_zh":"Token 使用量超过当前模型 TPM（每分钟 Token 数）阈值 2000000，请降低访问频率或联系腾讯云售后申请更高限额。","source":"gateway","request_id":"c68d1b6a-dc93-4550-a0eb-edd4b1807753"}`;

    expect(calculateDelay(1, tencentError)).toBe(20000);
    expect(calculateDelay(2, tencentError)).toBe(40000);
    expect(calculateDelay(3, tencentError)).toBe(60000); // capped at 60s
  });

  it('uses rate-limit backoff for general 429 and rate limit errors', () => {
    expect(calculateDelay(1, 'HTTP 429: Too Many Requests')).toBe(20000);
    expect(calculateDelay(1, 'Rate limit exceeded')).toBe(20000);
    expect(calculateDelay(1, 'Token usage exceeds model TPM limit')).toBe(20000);
    expect(calculateDelay(1, '请求频次过高，请降低访问频率')).toBe(20000);
  });

  it('uses standard backoff (2s base delay) for non-rate-limit errors', () => {
    expect(calculateDelay(1, 'Connection error')).toBe(2000);
    expect(calculateDelay(2, 'Connection error')).toBe(4000);
    expect(calculateDelay(1, '400 Bad Request')).toBe(2000);
    expect(calculateDelay(1, 'insufficient credits')).toBe(2000);
  });

  it('respects explicit retry-after delay when present in error message', () => {
    expect(calculateDelay(1, 'Rate limit exceeded. Try again in 15s')).toBe(15000);
    expect(calculateDelay(2, 'Rate limit exceeded. Try again in 15s')).toBe(15000);
    expect(calculateDelay(1, 'retry-after: 25')).toBe(25000);
    expect(calculateDelay(1, 'Your quota will reset after 8.5s')).toBe(8500);
    expect(calculateDelay(1, 'Please wait 30 seconds before retrying')).toBe(30000);
  });
});

describe('parseRetryAfterMs', () => {
  it('parses retry-after header style', () => {
    expect(parseRetryAfterMs('retry-after: 20')).toBe(20000);
    expect(parseRetryAfterMs('retry_after: 30s')).toBe(30000);
    expect(parseRetryAfterMs('retry-after=25s')).toBe(25000);
    expect(parseRetryAfterMs('retry-after: 500ms')).toBe(500);
  });

  it('parses try again in phrasing', () => {
    expect(parseRetryAfterMs('Please try again in 12s.')).toBe(12000);
    expect(parseRetryAfterMs('try again in ~15s')).toBe(15000);
    expect(parseRetryAfterMs('try again in 20 seconds')).toBe(20000);
    expect(parseRetryAfterMs('try again in 1 minute')).toBe(60000);
  });

  it('parses resets after / in phrasing', () => {
    expect(parseRetryAfterMs('quota will reset after 8.5s')).toBe(8500);
    expect(parseRetryAfterMs('resets in 10s')).toBe(10000);
    expect(parseRetryAfterMs('retry after 18 seconds')).toBe(18000);
  });

  it('parses JSON fields for retryDelay and quotaResetDelay', () => {
    expect(parseRetryAfterMs('{"retryDelay": "20s"}')).toBe(20000);
    expect(parseRetryAfterMs('{"quotaResetDelay": "500ms"}')).toBe(500);
    expect(parseRetryAfterMs('{"retryDelay": 15}')).toBe(15000);
  });

  it('returns null when no explicit delay is in error message', () => {
    expect(parseRetryAfterMs('Token usage exceeds current model TPM limit 2000000')).toBeNull();
    expect(parseRetryAfterMs('Connection error')).toBeNull();
    expect(parseRetryAfterMs('')).toBeNull();
  });
});

describe('formatDuration', () => {
  it('formats milliseconds', () => {
    expect(formatDuration(500)).toBe('500ms');
    expect(formatDuration(999)).toBe('999ms');
  });

  it('formats seconds', () => {
    expect(formatDuration(1000)).toBe('1.0s');
    expect(formatDuration(2500)).toBe('2.5s');
    expect(formatDuration(59999)).toMatch(/^[0-9]+\.[0-9]s$/);
  });

  it('formats minutes and seconds', () => {
    expect(formatDuration(60000)).toBe('1m 0s');
    expect(formatDuration(90000)).toBe('1m 30s');
    expect(formatDuration(125000)).toBe('2m 5s');
  });

  it('handles edge cases', () => {
    expect(formatDuration(0)).toBe('0ms');
  });
});

describe('getLastAssistantMessage', () => {
  it('returns undefined for empty entries', () => {
    expect(getLastAssistantMessage([])).toBeUndefined();
  });

  it('returns the last assistant message', () => {
    const entries = [
      { type: 'message', message: { role: 'user', content: 'hi' } },
      { type: 'message', message: { role: 'assistant', content: 'hello' } },
      { type: 'message', message: { role: 'toolResult', content: [] } },
    ];
    const result = getLastAssistantMessage(entries);
    expect(result?.role).toBe('assistant');
  });

  it('skips non-message entries', () => {
    const entries = [
      { type: 'custom', customType: 'test' },
      { type: 'message', message: { role: 'assistant', content: 'hello' } },
    ];
    const result = getLastAssistantMessage(entries);
    expect(result?.role).toBe('assistant');
  });

  it('returns undefined when no assistant messages', () => {
    const entries = [
      { type: 'message', message: { role: 'user', content: 'hi' } },
      { type: 'message', message: { role: 'toolResult', content: [] } },
    ];
    expect(getLastAssistantMessage(entries)).toBeUndefined();
  });

  it('searches from the end', () => {
    const entries = [
      { type: 'message', message: { role: 'assistant', content: 'first', id: '1' } },
      { type: 'message', message: { role: 'user', content: 'hi' } },
      { type: 'message', message: { role: 'assistant', content: 'second', id: '2' } },
    ];
    const result = getLastAssistantMessage(entries);
    expect((result as any)?.id).toBe('2');
  });
});

describe('RetryState', () => {
  let state: RetryState;

  beforeEach(() => {
    state = new RetryState();
  });

  it('initializes with zero attempt', () => {
    expect(state.getAttempt()).toBe(0);
    expect(state.getIsRetrying()).toBe(false);
    expect(state.getLastErrorMessage()).toBe('');
  });

  it('increments attempt on startRetry', () => {
    state.startRetry('error 1');
    expect(state.getAttempt()).toBe(1);
    expect(state.getIsRetrying()).toBe(true);
    expect(state.getLastErrorMessage()).toBe('error 1');

    state.endRetry();
    state.startRetry('error 2');
    expect(state.getAttempt()).toBe(2);
  });

  it('sets isRetrying to false on endRetry', () => {
    state.startRetry('error');
    expect(state.getIsRetrying()).toBe(true);
    state.endRetry();
    expect(state.getIsRetrying()).toBe(false);
  });

  it('resets all state on reset', () => {
    state.startRetry('error');
    state.reset();
    expect(state.getAttempt()).toBe(0);
    expect(state.getIsRetrying()).toBe(false);
    expect(state.getLastErrorMessage()).toBe('');
  });

  it('resets all state on succeed', () => {
    state.startRetry('error');
    state.startRetry('error 2');
    expect(state.getAttempt()).toBe(2);
    
    state.succeed();
    expect(state.getAttempt()).toBe(0);
    expect(state.getIsRetrying()).toBe(false);
    expect(state.getLastErrorMessage()).toBe('');
  });

  it('tracks different error messages', () => {
    state.startRetry('first error');
    expect(state.getLastErrorMessage()).toBe('first error');
    
    state.startRetry('second error');
    expect(state.getLastErrorMessage()).toBe('second error');
  });
});

describe('DEFAULT_BACKOFF_CONFIG', () => {
  it('has correct default values', () => {
    expect(DEFAULT_BACKOFF_CONFIG.baseDelayMs).toBe(2000);
    expect(DEFAULT_BACKOFF_CONFIG.maxDelayMs).toBe(60000);
    expect(DEFAULT_BACKOFF_CONFIG.multiplier).toBe(2);

    expect(RATE_LIMIT_BACKOFF_CONFIG.baseDelayMs).toBe(20000);
    expect(RATE_LIMIT_BACKOFF_CONFIG.maxDelayMs).toBe(60000);
    expect(RATE_LIMIT_BACKOFF_CONFIG.multiplier).toBe(2);
  });
});

describe('ContinuationState', () => {
  let state: ContinuationState;

  beforeEach(() => {
    state = new ContinuationState();
  });

  it('initializes with zero count', () => {
    expect(state.getCount()).toBe(0);
    expect(state.getIsContinuing()).toBe(false);
  });

  it('increments count on startContinuation', () => {
    state.startContinuation();
    expect(state.getCount()).toBe(1);
    expect(state.getIsContinuing()).toBe(true);
  });

  it('sets isContinuing to false on endContinuation', () => {
    state.startContinuation();
    expect(state.getIsContinuing()).toBe(true);
    state.endContinuation();
    expect(state.getIsContinuing()).toBe(false);
    // Count is preserved
    expect(state.getCount()).toBe(1);
  });

  it('tracks multiple continuations', () => {
    state.startContinuation();
    state.endContinuation();
    state.startContinuation();
    state.endContinuation();
    state.startContinuation();
    state.endContinuation();
    expect(state.getCount()).toBe(3);
  });

  it('resets all state on reset', () => {
    state.startContinuation();
    state.reset();
    expect(state.getCount()).toBe(0);
    expect(state.getIsContinuing()).toBe(false);
  });

  it('resets all state on complete', () => {
    state.startContinuation();
    state.endContinuation();
    state.startContinuation();
    expect(state.getCount()).toBe(2);
    state.complete();
    expect(state.getCount()).toBe(0);
    expect(state.getIsContinuing()).toBe(false);
  });
});
