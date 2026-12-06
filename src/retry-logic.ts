/**
 * Retry logic utilities
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isRateLimitError } from "./error-patterns.js";

/**
 * Configuration for exponential backoff
 */
export interface BackoffConfig {
  baseDelayMs: number;
  maxDelayMs: number;
  multiplier: number;
}

/**
 * Default backoff configuration
 */
export const DEFAULT_BACKOFF_CONFIG: BackoffConfig = {
  baseDelayMs: 2000,
  maxDelayMs: 60000,
  multiplier: 2,
};

/**
 * Backoff configuration for rate-limit / TPM / RPM errors.
 * TPM limits operate on a 1-minute (60s) window.
 * Starting at 20s allows 1/3 of the token window to expire on attempt 1,
 * and attempt 2 (40s) ensures the full 60s window has elapsed.
 */
export const RATE_LIMIT_BACKOFF_CONFIG: BackoffConfig = {
  baseDelayMs: 20000,
  maxDelayMs: 60000,
  multiplier: 2,
};

/**
 * Parse retry-after delay from error message, if provided by the provider/gateway.
 * Supports seconds, minutes, and milliseconds formats.
 * Returns delay in milliseconds, or null if no explicit delay is found.
 */
export function parseRetryAfterMs(errorMessage: string): number | null {
  if (!errorMessage) return null;

  // 1. JSON fields: "retryDelay": "20s", "retryDelay": 20, "quotaResetDelay": "15s"
  const jsonMatch = errorMessage.match(
    /(?:retryDelay|quotaResetDelay)["']?\s*:\s*["']?(\d+(?:\.\d+)?)\s*(s|sec|seconds?|ms|µs|us)?/i,
  );
  if (jsonMatch) {
    const val = parseFloat(jsonMatch[1]);
    const unit = jsonMatch[2]?.toLowerCase();
    if (unit === "ms") return Math.round(val);
    if (unit === "µs" || unit === "us") return Math.max(1, Math.round(val / 1000));
    return Math.round(val * 1000);
  }

  // 2. HTTP header style in body: "retry-after: 20", "retry_after: 20s"
  const headerMatch = errorMessage.match(
    /retry[-_]after["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)\s*(s|sec|seconds?|ms)?/i,
  );
  if (headerMatch) {
    const val = parseFloat(headerMatch[1]);
    const unit = headerMatch[2]?.toLowerCase();
    if (unit === "ms") return Math.round(val);
    return Math.round(val * 1000);
  }

  // 3. Natural language: "try again in 20s", "try again in ~15s", "try again in 2 minutes"
  const tryAgainMatch = errorMessage.match(
    /try again in\s*~?\s*(\d+(?:\.\d+)?)\s*(s|sec|seconds?|m|min|minutes?)/i,
  );
  if (tryAgainMatch) {
    const val = parseFloat(tryAgainMatch[1]);
    const unit = tryAgainMatch[2]?.toLowerCase();
    if (unit?.startsWith("m")) return Math.round(val * 60 * 1000);
    return Math.round(val * 1000);
  }

  // 4. "retry after 20s", "retry after 20 seconds"
  const retryAfterMatch = errorMessage.match(
    /retry after\s+(\d+(?:\.\d+)?)\s*(s|sec|seconds?|m|min|minutes?)/i,
  );
  if (retryAfterMatch) {
    const val = parseFloat(retryAfterMatch[1]);
    const unit = retryAfterMatch[2]?.toLowerCase();
    if (unit?.startsWith("m")) return Math.round(val * 60 * 1000);
    return Math.round(val * 1000);
  }

  // 5. "resets after 15s", "resets in 8.5s", "reset after 10 seconds"
  const resetMatch = errorMessage.match(
    /resets?\s+(?:after|in)\s+(\d+(?:\.\d+)?)\s*(s|sec|seconds?|m|min|minutes?)/i,
  );
  if (resetMatch) {
    const val = parseFloat(resetMatch[1]);
    const unit = resetMatch[2]?.toLowerCase();
    if (unit?.startsWith("m")) return Math.round(val * 60 * 1000);
    return Math.round(val * 1000);
  }

  // 6. "wait 15 seconds", "please wait 20s before retrying"
  const waitMatch = errorMessage.match(
    /wait\s+(\d+(?:\.\d+)?)\s*(s|sec|seconds?)/i,
  );
  if (waitMatch) {
    const val = parseFloat(waitMatch[1]);
    return Math.round(val * 1000);
  }

  return null;
}

/**
 * Calculate delay with exponential backoff and cap.
 * When an error message is provided:
 * 1. If provider specified an explicit retry delay (e.g. "try again in 20s"), use it.
 * 2. If the error is a rate limit / TPM / RPM error, use RATE_LIMIT_BACKOFF_CONFIG (20s base delay).
 * 3. Otherwise, use standard backoff (2s base delay).
 */
export function calculateDelay(
  attempt: number,
  configOrError?: BackoffConfig | string,
  errorMessage?: string,
): number {
  let config: BackoffConfig = DEFAULT_BACKOFF_CONFIG;
  let error: string | undefined = errorMessage;

  if (typeof configOrError === "string") {
    error = configOrError;
  } else if (configOrError) {
    config = configOrError;
  }

  // 1. If explicit retry delay was given by provider, respect it (clamped to [1s, maxDelayMs])
  if (error) {
    const explicitDelay = parseRetryAfterMs(error);
    if (explicitDelay !== null) {
      return Math.min(Math.max(explicitDelay, 1000), config.maxDelayMs);
    }
  }

  // 2. If rate-limit / TPM error and using default config, use rate-limit backoff (20s base)
  if (error && isRateLimitError(error) && config === DEFAULT_BACKOFF_CONFIG) {
    config = RATE_LIMIT_BACKOFF_CONFIG;
  }

  const delay = config.baseDelayMs * Math.pow(config.multiplier, attempt - 1);
  return Math.min(delay, config.maxDelayMs);
}

/**
 * Format duration for display
 */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60000);
  const seconds = ((ms % 60000) / 1000).toFixed(0);
  return `${minutes}m ${seconds}s`;
}

/**
 * Get the last assistant message from session entries
 */
export function getLastAssistantMessage(entries: unknown[]): AgentMessage | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as { type?: string; message?: AgentMessage };
    if (entry.type === "message" && entry.message?.role === "assistant") {
      return entry.message;
    }
  }
  return undefined;
}

/**
 * Retry state manager for tracking attempts
 */
export class RetryState {
  private attempt = 0;
  private isRetrying = false;
  private lastErrorMessage = "";

  getAttempt(): number {
    return this.attempt;
  }

  getIsRetrying(): boolean {
    return this.isRetrying;
  }

  getLastErrorMessage(): string {
    return this.lastErrorMessage;
  }

  startRetry(errorMessage: string): void {
    this.isRetrying = true;
    this.attempt++;
    this.lastErrorMessage = errorMessage;
  }

  endRetry(): void {
    this.isRetrying = false;
  }

  reset(): void {
    this.attempt = 0;
    this.isRetrying = false;
    this.lastErrorMessage = "";
  }

  succeed(): void {
    this.attempt = 0;
    this.isRetrying = false;
    this.lastErrorMessage = "";
  }
}

/**
 * State manager for tracking max_tokens continuations.
 *
 * Unlike RetryState (which caps nothing but counts retries), continuations are
 * also uncapped — each one produces valid output and the model naturally
 * terminates when done, so there is no reason to impose a limit.
 */
export class ContinuationState {
  private count = 0;
  private isContinuing = false;

  getCount(): number {
    return this.count;
  }

  getIsContinuing(): boolean {
    return this.isContinuing;
  }

  startContinuation(): void {
    this.isContinuing = true;
    this.count++;
  }

  endContinuation(): void {
    this.isContinuing = false;
  }

  /**
   * Called when a turn completes without hitting max_tokens.
   * Resets the counter since the model finished normally.
   */
  complete(): void {
    this.count = 0;
    this.isContinuing = false;
  }

  reset(): void {
    this.count = 0;
    this.isContinuing = false;
  }
}
