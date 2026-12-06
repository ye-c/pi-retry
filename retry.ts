import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { Agent } from "@earendil-works/pi-agent-core";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import {
  has400or413Error,
  hasCreditError,
  hasConnectionError,
  hasRateLimitError,
  isRateLimitError,
  hasRetryableError,
  isNonRetryableError,
  isSilencedError,
  hasQuotaExhaustedError,
  hasMaxTokensStop,
  hasEmptyStop,
  isContextOverflowError,
  isAssistantMessage,
  getLastAssistantMessage,
  calculateDelay,
  formatDuration,
  getErrorCategory,
  RetryState,
  ContinuationState,
  RETRY_TRIGGER_CUSTOM_TYPE,
  CONTINUATION_CUSTOM_TYPE,
} from "./src/index.js";

const RETRY_STARTED_EVENT = "pi-retry:started";
const RETRY_COMPLETED_EVENT = "pi-retry:completed";
const RETRY_CANCELLED_EVENT = "pi-retry:cancelled";

/**
 * Unified retry extension — retries EVERY error by default.
 *
 * Philosophy: any assistant message with stopReason === "error" is retried
 * indefinitely with exponential backoff, except a small blacklist of known
 * permanent failures and hard-stop conditions (invalid API key, model not
 * found, quota/session-limit/budget exhaustion, suspended accounts, etc.).
 *
 * Specific categories (400/413, credit, connection, stream exhaustion, etc.)
 * are tracked for diagnostics but all share the same retry mechanism.
 *
 * Features:
 * - Automatic detection and retry for ALL errors (catch-all)
 * - Indefinite retry with exponential backoff (capped at 60s)
 * - Auto-continuation when model hits max output tokens (stopReason "length")
 * - Retry triggers are hidden in the TUI and serialized as provider-valid user turns
 * - Unified manual controls via /retry command
 *
 * Continuation mechanism:
 *   - A hidden custom message starts or joins a canonical AgentSession turn
 *   - The message remains in context as a provider-valid user turn
 *   - AgentSession remains authoritative for busy state and queued messages
 *
 * Retry loop design:
 *   - The agent_end handler detects retryable errors but does NOT sleep.
 *     It fires triggerInvisibleContinue() immediately, keeping processEvents
 *     unblocked so the agent can finish its run and become idle.
 *   - triggerInvisibleContinue() owns the retry loop: it waits for idle,
 *     removes error assistant messages from live state, queues a hidden
 *     AgentSession turn, and checks the result. On error it sleeps outside
 *     processEvents and retries, up to MAX_RETRIES (10) attempts. On success,
 *     user abort, or hitting the retry cap the loop exits.
 */

// The live Agent of the session that is currently running.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _agent: Agent | null = null;

// The live AgentSession that currently owns the run. Waiting on it (instead of
// only on the Agent) observes the full session run state — queued follow-ups
// included — so a single settled low-level run cannot be mistaken for the
// whole session going idle.
let _session: AgentSession | null = null;

// `Agent.prototype.subscribe` alone is NOT a reliable capture point: every
// Agent created in the process (subagents, nested tool agents) subscribes too,
// so the last subscriber wins and `_agent` can point at an unrelated agent.
// When that happens `getLastError()` reads the wrong transcript, sees no error,
// and the retry loop exits as if the turn had succeeded — a silent no-retry.
// Authoritative refresh therefore happens on AgentSession, where `this` is the
// session that actually owns the run.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function refreshAgent(session: any): void {
  if (session?.agent) {
    _agent = session.agent;
    _session = session;
  }
}

const _origSubscribe = Agent.prototype.subscribe as (...args: any[]) => any;
Agent.prototype.subscribe = function (this: Agent, ...args: any[]) {
  // Bootstrap only — overwritten by refreshAgent() before any retry decision.
  if (!_agent) _agent = this;
  return _origSubscribe.apply(this, args);
};

// Runs immediately before extension handlers receive the event, so `_agent` is
// already correct when pi-retry's agent_end handler inspects it below.
const _origEmitExtensionEvent = (AgentSession.prototype as any)
  ._emitExtensionEvent;
(AgentSession.prototype as any)._emitExtensionEvent = function (
  this: any,
  event: any,
) {
  if (event?.type === "agent_end" || event?.type === "turn_end") {
    refreshAgent(this);
  }
  return _origEmitExtensionEvent.call(this, event);
};

// Monkey-patch AgentSession._prepareRetry to suppress the built-in retry
// when pi-retry's loop is driving. Without this, both the built-in retry
// and pi-retry race to handle the same error: the built-in retry counts
// 3 failed attempts and shows "Retry failed after 3 attempts: ...",
// while pi-retry is still looping indefinitely in the background.
//
// When _continueInProgress is true (pi-retry is running), _prepareRetry
// returns false immediately, so _handlePostAgentRun falls through to
// the compaction check and the while loop in _runAgentPrompt exits
// cleanly. No auto_retry_start/end events, no "Retry failed" message.
//
// When _continueInProgress is false (pi-retry is not active), the
// built-in retry works normally as a fallback.
const _origPrepareRetry = (AgentSession.prototype as any)._prepareRetry;
(AgentSession.prototype as any)._prepareRetry = function (
  this: any,
  message: any,
) {
  refreshAgent(this);
  if (_continueInProgress && _continueInputGeneration === _inputGeneration) {
    return Promise.resolve(false);
  }
  // Rate-limit errors (e.g. 429, TPM, RPM) require waiting out the window (20s+).
  // Suppress built-in 3-attempt rapid retry (2s/4s/8s) so pi-retry's backoff loop
  // handles it cleanly without premature failure notifications.
  if (isRateLimitError(message?.errorMessage ?? "")) {
    return Promise.resolve(false);
  }
  return _origPrepareRetry.call(this, message);
};

// Per-category retry state (for diagnostics / messaging)
const state400 = new RetryState();
const stateCredit = new RetryState();
const stateConnection = new RetryState();
const stateRateLimit = new RetryState();
const stateOther = new RetryState();

// Max_tokens continuation state (indefinite — no cap needed)
const stateContinuation = new ContinuationState();

// Empty / think-only stop continuation state — BOUNDED by design: the model
// decided to end its turn with no usable output (zero text, zero tool calls;
// Anthropic's documented empty responses with end_turn / reasoning budget
// exhaustion). It gets ONE nudge, then we give up rather than burning tokens
// looping on a model that has decided it is done.
const stateEmptyStop = new ContinuationState();
const MAX_EMPTY_CONTINUATIONS = 1;

// Abort flag: set when Pi's active signal is aborted or turn_end reports
// stopReason "aborted", cleared on session_start and fresh user activity.
// Prevents triggerInvisibleContinue() from starting a hidden retry turn after
// the user explicitly cancelled, even if a tool/provider reports an error.
let _userAborted = false;

// Global safety net: stop the error-retry loop after this many attempts.
// The retry loop is otherwise infinite, which is correct while budget/quota
// errors are unrecognised but catastrophic if a provider error slips through
// and never resolves. After MAX_RETRIES failed retries the loop stops and
// leaves the error visible for /retry status.
const MAX_RETRIES = 10;

// Mutex: only one triggerInvisibleContinue may be in-flight at a time.
// Without this, concurrent agent_end events (or a manual /retry during an
// automatic retry) could queue duplicate turns for the same failure.
let _continueInProgress = false;
// Session generation that owns the retry mutex and its Escape handler.
let _continueGeneration: number | null = null;
let _continueInputGeneration: number | null = null;
let _inputGeneration = 0;
let _retryLifecycleId = 0;

// Session generation counter: incremented on every session_start.
// The retry loop captures the current generation when it starts and exits
// when it changes — this handles /new and other session switches.
let _sessionGeneration = 0;

let _terminalInputUnsubscribe: (() => void) | null = null;

// Interruptible sleep: polls _userAborted and _sessionGeneration every
// 100ms.  Returns true if interrupted (abort or session change), false if
// the full delay elapsed normally.
function interruptibleSleep(
  ms: number,
  generation: number,
  inputGeneration: number,
): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const checkInterval = 100;
    let elapsed = 0;
    const timer = setInterval(() => {
      elapsed += checkInterval;
      if (
        _userAborted ||
        _sessionGeneration !== generation ||
        _inputGeneration !== inputGeneration
      ) {
        clearInterval(timer);
        resolve(true);
      } else if (elapsed >= ms) {
        clearInterval(timer);
        resolve(false);
      }
    }, checkInterval);
  });
}

// Remove the error assistant message at the end of agent state, if present.
// Same technique used by the built-in retry in _prepareRetry — the error
// message stays in the session journal for history but is removed from the
// agent's live transcript so the LLM receives a clean context on retry.
// These three helpers take the agent as a parameter instead of reading the
// module-level `_agent`: a retry loop must stay bound to the agent it started
// with, even if `_agent` is repointed by a concurrent session mid-loop.
function getLastError(agent: Agent | null): string | undefined {
  if (!agent) return undefined;
  const messages = agent.state.messages;
  const lastMsg = messages[messages.length - 1];
  if (lastMsg?.role === "assistant" && lastMsg.stopReason === "error") {
    return lastMsg.errorMessage;
  }
  return undefined;
}

function removeErrorFromAgentState(agent: Agent | null): void {
  if (!agent) return;
  const messages = agent.state.messages;
  const lastMsg = messages[messages.length - 1];
  if (lastMsg?.role === "assistant" && lastMsg.stopReason === "error") {
    agent.state.messages = messages.slice(0, -1);
  }
}

type HiddenTurnKind = "retry" | "continue" | "empty";

function getHiddenTurnKind(agent: Agent | null): HiddenTurnKind | null {
  if (!agent) return null;
  const messages = agent.state.messages;
  const lastMsg = messages[messages.length - 1];
  if (lastMsg?.role !== "assistant") return null;
  if (lastMsg.stopReason === "error") return "retry";
  if (lastMsg.stopReason === "length") return "continue";
  if (hasEmptyStop(lastMsg)) return "empty";
  return null;
}

export default function (pi: ExtensionAPI) {
  pi.on("input", () => {
    _inputGeneration++;
    // The generation change cancels any older loop; the new user request gets
    // its own retry eligibility even if the previous request was aborted.
    _userAborted = false;
  });

  // Reset retry counters on successful completion (not max_tokens, not error)
  pi.on("turn_end", async (event, ctx) => {
    const msg = event.message as any;
    if (
      ctx.signal?.aborted ||
      (msg.role === "assistant" && msg.stopReason === "aborted")
    ) {
      // User cancelled — reset retry state so it doesn't leak into other
      // branches of the session tree. The signal check matters for tool calls:
      // some tools/providers finish with an error-shaped result after abort.
      state400.reset();
      stateCredit.reset();
      stateConnection.reset();
      stateRateLimit.reset();
      stateOther.reset();
      stateContinuation.endContinuation();
      stateEmptyStop.endContinuation();
      // Signal to any in-flight triggerInvisibleContinue or pending retry
      // that the user has cancelled — do not queue another retry turn.
      _userAborted = true;
      return;
    }
    if (msg.role === "assistant" && msg.stopReason !== "error") {
      if (msg.stopReason !== "length") {
        // Normal completion — reset everything including continuation count
        state400.succeed();
        stateCredit.succeed();
        stateConnection.succeed();
        stateRateLimit.succeed();
        stateOther.succeed();
        stateContinuation.complete();
        stateEmptyStop.complete();
        // Clear abort flag — this is a fresh successful turn, so any
        // previous abort is stale and shouldn't block future retries.
        _userAborted = false;
      }
    }
  });

  // Handle errors and max_tokens on agent_end.
  //
  // IMPORTANT: this handler must return quickly and NOT await sleep().
  // The handler is invoked inside processEvents(), which blocks finishRun()
  // until all listeners settle. A sleep here freezes the entire agent —
  // no UI updates, no abort handling, no event processing.
  //
  // Instead, the handler detects errors and kicks off
  // triggerInvisibleContinue(), which owns the retry loop with backoff
  // sleeps that happen AFTER processEvents returns (outside the agent run).
  pi.on("agent_end", async (_event, ctx) => {
    // Prefer Pi's run signal over provider-specific stop-reason mapping. An
    // Escape during a Fabric/core tool may settle as an error-shaped result,
    // but it is still a user cancellation and must never schedule a retry.
    if (ctx.signal?.aborted) {
      _userAborted = true;
      return;
    }

    const entries = ctx.sessionManager.getEntries();
    const lastAssistant = getLastAssistantMessage(entries);

    if (!lastAssistant || !isAssistantMessage(lastAssistant)) {
      return;
    }

    // Guard: if the user aborted, do not queue another retry turn.
    if (_userAborted) return;

    // If the retry loop is already driving, don't interfere — it will
    // see the new error on its next loop iteration.
    if (_continueInProgress && _continueInputGeneration === _inputGeneration)
      return;

    // Check for max_tokens stop — auto-continue with a hidden TUI message
    if (
      hasMaxTokensStop(lastAssistant) &&
      !stateContinuation.getIsContinuing()
    ) {
      stateContinuation.startContinuation();
      ctx.ui.notify(
        `Max tokens reached — auto-continuing (continuation ${stateContinuation.getCount()})...`,
        "info",
      );
      void triggerInvisibleContinue("continue");
      stateContinuation.endContinuation();
      return;
    }

    // Empty / think-only stop — the model ended its turn with NO usable
    // output (zero text blocks, zero tool calls; only thinking or nothing).
    // Anthropic documents these as "empty responses with end_turn". Not an
    // error, but not a usable turn either: without this the agent just goes
    // silent. Remedy (per Anthropic docs): one continuation prompt in a new
    // user message. Bounded on purpose — a model that returns empty once
    // tends to be done (see MAX_EMPTY_CONTINUATIONS).
    if (hasEmptyStop(lastAssistant) && !stateEmptyStop.getIsContinuing()) {
      stateEmptyStop.startContinuation();
      ctx.ui.notify(
        `Empty response - nudging once to produce output (continuation ${stateEmptyStop.getCount()})...`,
        "info",
      );
      void triggerInvisibleContinue("empty");
      stateEmptyStop.endContinuation();
      return;
    }

    // Context overflow: defer to compaction. Do NOT retry here.
    //
    // Retrying the same oversized context before compaction would produce an
    // uncapped overflow loop. Leave _continueInProgress false so Pi can run
    // its normal compaction and retry path with the reduced context.
    if (isContextOverflowError(lastAssistant)) {
      ctx.ui.notify(
        "Context overflow — deferring to compaction (auto-retry after compact).",
        "info",
      );
      return;
    }

    // Catch-all: retry ANY error except known permanent failures
    if (hasRetryableError(lastAssistant)) {
      const errorMsg = lastAssistant.errorMessage || "Unknown error";
      const category = getErrorCategory(errorMsg);

      // Pick the right state tracker for diagnostics
      let state: RetryState;
      if (category === "400-413") {
        state = state400;
      } else if (category === "credit") {
        state = stateCredit;
      } else if (category === "connection") {
        state = stateConnection;
      } else if (isRateLimitError(errorMsg)) {
        state = stateRateLimit;
      } else {
        state = stateOther;
      }

      if (state.getIsRetrying()) return;

      // Record the error for diagnostics but do NOT sleep here.
      // The retry loop in triggerInvisibleContinue handles backoff.
      state.startRetry(errorMsg);
      state.endRetry();

      void triggerInvisibleContinue("retry");
      return;
    }

    // Log non-retryable errors so the user knows why we didn't retry
    // (silenced errors are neither retried nor shown)
    if (isNonRetryableError(lastAssistant) && !isSilencedError(lastAssistant)) {
      const errorMsg = lastAssistant.errorMessage || "Unknown error";
      ctx.ui.notify(
        hasQuotaExhaustedError(lastAssistant)
          ? `Quota/limit exhausted — not retrying (fix plan/billing or wait for the reset window, then /retry): ${errorMsg.substring(0, 100)}`
          : `Non-retryable error (not retried): ${errorMsg.substring(0, 100)}`,
        "error",
      );
    }
  });

  // Unified /retry command with subcommands
  pi.registerCommand("retry", {
    description:
      "Unified retry controls: /retry (manual trigger), /retry status (diagnostics), /retry reset (clear state)",
    handler: async (args, ctx) => {
      // pi passes `args` as a STRING (e.g. "status" or "reset", "" for
      // bare /retry), not an array. Take the first whitespace-delimited token.
      const subcommand = args.trim().split(/\s+/)[0]?.toLowerCase();

      // /retry status - Show diagnostics
      if (subcommand === "status") {
        const entries = ctx.sessionManager.getEntries();
        const lastAssistant = getLastAssistantMessage(entries);

        let status = "=== Retry Status ===\n\n";

        // 400/413 state
        status += "400/413 Errors:\n";
        status += `  Current attempt: ${state400.getAttempt()}\n`;
        status += `  Is retrying: ${state400.getIsRetrying()}\n`;
        status += `  Last error: ${state400.getLastErrorMessage().substring(0, 100) || "None"}\n\n`;

        // Credit state
        status += "Credit Errors:\n";
        status += `  Current attempt: ${stateCredit.getAttempt()}\n`;
        status += `  Is retrying: ${stateCredit.getIsRetrying()}\n`;
        status += `  Last error: ${stateCredit.getLastErrorMessage().substring(0, 100) || "None"}\n\n`;

        // Connection state
        status += "Connection Errors:\n";
        status += `  Current attempt: ${stateConnection.getAttempt()}\n`;
        status += `  Is retrying: ${stateConnection.getIsRetrying()}\n`;
        status += `  Last error: ${stateConnection.getLastErrorMessage().substring(0, 100) || "None"}\n\n`;

        // Rate limit state
        status += "Rate Limit / TPM Errors:\n";
        status += `  Current attempt: ${stateRateLimit.getAttempt()}\n`;
        status += `  Is retrying: ${stateRateLimit.getIsRetrying()}\n`;
        status += `  Last error: ${stateRateLimit.getLastErrorMessage().substring(0, 100) || "None"}\n\n`;

        // Other / catch-all state
        status += "Other Errors (catch-all):\n";
        status += `  Current attempt: ${stateOther.getAttempt()}\n`;
        status += `  Is retrying: ${stateOther.getIsRetrying()}\n`;
        status += `  Last error: ${stateOther.getLastErrorMessage().substring(0, 100) || "None"}\n\n`;

        // Continuation state
        status += "Max Tokens Continuation:\n";
        status += `  Continuations used: ${stateContinuation.getCount()}\n`;
        status += `  Is continuing: ${stateContinuation.getIsContinuing()}\n`;
        status += `  Trigger: hidden provider-valid AgentSession turn\n\n`;

        // Empty-stop continuation state
        status += "Empty/Think-only Stop Continuation:\n";
        status += `  Continuations used: ${stateEmptyStop.getCount()}\n`;
        status += `  Is continuing: ${stateEmptyStop.getIsContinuing()}\n`;
        status += `  Cap: ${MAX_EMPTY_CONTINUATIONS} nudge(s), then give up\n\n`;

        // Config
        status += "Configuration:\n";
        status += `  Base delay: 2000ms (rate limits / TPM: 20000ms)\n`;
        status += `  Max delay: 60000ms\n`;
        status += `  Backoff multiplier: 2\n`;
        status += `  Retry loop: error retries capped at ${MAX_RETRIES} attempts (continuation for max_tokens is uncapped)\n\n`;

        // Last assistant info
        if (lastAssistant && isAssistantMessage(lastAssistant)) {
          status += "Last Assistant Message:\n";
          status += `  Stop reason: ${lastAssistant.stopReason}\n`;
          status += `  Error message: ${lastAssistant.errorMessage?.substring(0, 100) || "None"}\n`;
          if (lastAssistant.errorMessage) {
            status += `  Error category: ${getErrorCategory(lastAssistant.errorMessage)}`;
          }
        }

        ctx.ui.notify(status, "info");
        return;
      }

      // /retry reset - Reset all state
      if (subcommand === "reset") {
        state400.reset();
        stateCredit.reset();
        stateConnection.reset();
        stateRateLimit.reset();
        stateOther.reset();
        stateContinuation.reset();
        stateEmptyStop.reset();
        _userAborted = false;
        ctx.ui.notify("All retry counters reset", "info");
        return;
      }

      // /retry (no args) - Manual trigger with auto-detection
      const entries = ctx.sessionManager.getEntries();
      const lastAssistant = getLastAssistantMessage(entries);

      if (!lastAssistant || !isAssistantMessage(lastAssistant)) {
        ctx.ui.notify("No assistant message found to retry", "warning");
        return;
      }

      // Manual /retry overrides any previous abort — the user is
      // explicitly requesting a retry, so clear the abort flag.
      _userAborted = false;

      // Auto-detect: max_tokens continuation takes priority
      if (hasMaxTokensStop(lastAssistant)) {
        ctx.ui.notify("Manually continuing after max_tokens...", "info");
        void triggerInvisibleContinue("continue");
        return;
      }

      // Empty / think-only stop — nudge once
      if (hasEmptyStop(lastAssistant)) {
        ctx.ui.notify("Empty response — nudging once...", "info");
        void triggerInvisibleContinue("empty");
        return;
      }

      // Context overflow: don't retry in place — reducing context is required.
      // Compaction (pi-vcc / /compact) handles it and auto-retries. Retrying
      // without compaction loops forever on a genuinely oversized payload.
      if (isContextOverflowError(lastAssistant)) {
        ctx.ui.notify(
          "Context overflow — use /compact (or /pi-vcc) to reduce context. Compaction auto-retries.",
          "info",
        );
        return;
      }

      // Non-retryable errors (permanent failures + quota/budget
      // exhaustion): report clearly instead of the generic fallback.
      if (isNonRetryableError(lastAssistant)) {
        const errorMsg = lastAssistant.errorMessage || "Unknown error";
        ctx.ui.notify(
          hasQuotaExhaustedError(lastAssistant)
            ? `Quota/limit exhausted — resolve the plan/billing issue or wait for the reset window first: ${errorMsg.substring(0, 100)}`
            : `Non-retryable error (fix the underlying issue first, then /retry): ${errorMsg.substring(0, 100)}`,
          "warning",
        );
        return;
      }

      // Auto-detect error type and trigger appropriate retry
      if (has400or413Error(lastAssistant)) {
        ctx.ui.notify("Manually retrying 400/413 error...", "info");
        state400.reset();
        void triggerInvisibleContinue("retry");
        return;
      }

      if (hasCreditError(lastAssistant)) {
        ctx.ui.notify("Manually retrying credit error...", "info");
        stateCredit.reset();
        void triggerInvisibleContinue("retry");
        return;
      }

      if (hasConnectionError(lastAssistant)) {
        ctx.ui.notify("Manually retrying connection error...", "info");
        stateConnection.reset();
        void triggerInvisibleContinue("retry");
        return;
      }

      if (hasRateLimitError(lastAssistant)) {
        ctx.ui.notify("Manually retrying rate limit error...", "info");
        stateRateLimit.reset();
        void triggerInvisibleContinue("retry");
        return;
      }

      // Catch-all: any other retryable error
      if (hasRetryableError(lastAssistant)) {
        ctx.ui.notify("Manually retrying error...", "info");
        stateOther.reset();
        void triggerInvisibleContinue("retry");
        return;
      }

      // No error detected - show status instead
      ctx.ui.notify(
        "No retryable error detected. Use '/retry status' for diagnostics.",
        "warning",
      );
    },
  });

  // Initialize
  pi.on("session_start", async (_event, ctx) => {
    // Bump the generation counter so any in-flight retry loop from a
    // previous session exits on its next checkpoint (within 100ms during
    // backoff sleep, or immediately after a hidden retry turn settles).
    _sessionGeneration++;

    state400.reset();
    stateCredit.reset();
    stateConnection.reset();
    stateRateLimit.reset();
    stateOther.reset();
    stateContinuation.reset();
    stateEmptyStop.reset();
    // Do NOT reset _continueInProgress here — the in-flight loop's
    // finally block releases its owner token. Resetting it here could allow
    // a second loop to start before the old one has settled.
    _userAborted = false;

    _terminalInputUnsubscribe?.();
    _terminalInputUnsubscribe = null;

    if (ctx.mode === "tui") {
      _terminalInputUnsubscribe = ctx.ui.onTerminalInput((data) => {
        if (
          !matchesKey(data, "escape") ||
          !_continueInProgress ||
          _continueGeneration !== _sessionGeneration
        ) {
          return undefined;
        }

        // Cancel pi-retry's out-of-band loop, but let Pi's native interrupt
        // handler receive the same key. Pi owns the active turn and queue: its
        // handler aborts the current tool/model call and clears any queued
        // steer/follow-up messages. Consuming Escape here bypasses that cleanup
        // and can let AgentSession continue after the user asked it to stop.
        _userAborted = true;
        return undefined;
      });
    }
  });

  // Lifecycle events are best-effort side-channel signals for other
  // extensions. The captured `pi` handle is invalidated when the session is
  // reloaded or replaced, and the retry loop outlives those moments, so an
  // emit from here can throw a stale-ctx error. Never let that kill the
  // process — the loop's own state cleanup must still run.
  function _safeEmit(event: string, payload: { retryId: number }) {
    try {
      pi.events.emit(event, payload);
    } catch {
      // Extension invalidated; nobody is listening anymore.
    }
  }

  // Retry loop driver — the core of pi-retry.
  //
  // Unlike the original one-shot design, this function loops. After each
  // hidden AgentSession turn it checks the result:
  //   - Success: loop exits when the stop reason is neither error nor length.
  //   - Error: sleep with backoff, then retry the request.
  //   - Length: sleep with backoff, then continue the response.
  //   - User abort: loop exits immediately.
  //
  // The backoff sleep happens AFTER the hidden turn settles and processEvents
  // has settled, so it does NOT block the agent. The agent is idle during
  // the sleep and can respond to user input (e.g. Escape to abort).
  //
  // Before each retry, the error assistant message is removed from
  // agent.state.messages so the LLM receives a clean context (same
  // technique as the built-in retry's _prepareRetry).
  async function triggerInvisibleContinue(initialKind: HiddenTurnKind) {
    // Bind the loop to one agent. Never re-read `_agent` inside the loop: a
    // subagent or another session finishing mid-loop would otherwise swap the
    // transcript out from under us.
    const agent = _agent;
    if (!agent) {
      _notifyFn?.(
        "pi-retry: lost the agent handle, cannot auto-retry. Use /retry to retry manually.",
        "error",
      );
      return;
    }

    // Guard: if the user aborted, do not queue another retry turn.
    if (_userAborted) return;

    // Guard: mutex — if a previous continue is still in-flight, skip
    if (_continueInProgress) return;
    _continueInProgress = true;
    const retryLifecycleId = ++_retryLifecycleId;
    let didRetryComplete = false;
    _safeEmit(RETRY_STARTED_EVENT, { retryId: retryLifecycleId });

    // Capture the current session generation. If /new fires while we're
    // looping, _sessionGeneration will increment and the loop will exit.
    const myGeneration = _sessionGeneration;
    const myInputGeneration = _inputGeneration;
    _continueGeneration = myGeneration;
    _continueInputGeneration = myInputGeneration;

    try {
      // Wait for the current run to finish (activeRun resolves in
      // finishRun() after agent_end listeners return).
      await agent.waitForIdle();

      // Re-check after waitForIdle: the user may have aborted or the
      // session may have changed while we were waiting.
      if (
        _userAborted ||
        _sessionGeneration !== myGeneration ||
        _inputGeneration !== myInputGeneration
      )
        return;

      let attempt = 0;
      let hiddenTurnKind: HiddenTurnKind | null = initialKind;
      // Empty-stop nudges are bounded: MAX_EMPTY_CONTINUATIONS total
      // continuation requests, then we give up (the model decided it is done).
      let emptyNudges = 0;

      // Loop until success, abort, or session change.
      while (true) {
        if (
          _userAborted ||
          _sessionGeneration !== myGeneration ||
          _inputGeneration !== myInputGeneration
        )
          return;

        // Preserve the trigger kind before removing a trailing error from
        // live state. Length-stopped output stays in context so the model can
        // continue from it; error messages remain only in the session journal.
        if (!hiddenTurnKind) {
          didRetryComplete = true;
          return;
        }

        // Global safety net: after MAX_RETRIES failed error-retry attempts, stop
        // and surface the error instead of looping forever. This catches errors
        // that slip past the non-retryable/overflow blacklists (e.g. an unknown
        // provider error that never resolves). Continuations (max_tokens) are
        // not counted — they produce valid output and terminate naturally.
        if (hiddenTurnKind === "retry" && attempt >= MAX_RETRIES) {
          _notifyRetriesExhausted(MAX_RETRIES);
          return;
        }

        // Empty-stop cap: a model that produced no usable output and answers
        // the nudge with another empty turn is decided, not stalled. Stop
        // after MAX_EMPTY_CONTINUATIONS rather than looping forever.
        if (hiddenTurnKind === "empty") {
          if (emptyNudges >= MAX_EMPTY_CONTINUATIONS) {
            _notifyFn?.(
              `Empty response after ${emptyNudges} continuation(s) - giving up (model keeps ending the turn with no output).`,
              "warning",
            );
            return;
          }
          emptyNudges++;
        }

        const currentError = getLastError(agent);

        attempt++;
        const delay = calculateDelay(attempt, currentError);

        // Notify the user about the upcoming retry attempt.
        _notifyRetryAttempt(attempt, delay, currentError);

        // Snapshot the transcript tail before sleeping: the trailing error
        // message is deliberately left in the live transcript across the
        // backoff, so it doubles as the evidence for the post-sleep re-check.
        // (When the tail is already unreadable — legacy callers that only
        // journal the error — there is nothing to compare against.)
        const kindBeforeSleep = getHiddenTurnKind(agent);

        // Interruptible sleep with backoff BEFORE the retry attempt.
        // Polls _userAborted and _sessionGeneration every 100ms so ESC
        // and /new take effect within 100ms instead of waiting for the
        // full backoff (up to 60s).
        const interrupted = await interruptibleSleep(
          delay,
          myGeneration,
          myInputGeneration,
        );
        if (interrupted || _inputGeneration !== myInputGeneration) return;

        // Backoff windows reach 60s, so the session can heal on its own before
        // we ever wake up: a follow-up turn succeeds, compaction retries, or
        // the caller clears the error. Sending a retry trigger then queues a
        // phantom turn behind a healthy one, which re-runs the request a second
        // time. Re-read the transcript tail and bail out if it moved.
        const kindAfterSleep = getHiddenTurnKind(agent);
        if (kindAfterSleep !== hiddenTurnKind) {
          // Healed: the tail is no longer an error/length/empty turn. If the
          // snapshot showed a hidden turn that has since disappeared, mark the
          // loop complete; a vanished tail with no prior evidence is just an
          // unreadable transcript, so fall through and retry as before.
          if (!kindAfterSleep && kindBeforeSleep) didRetryComplete = true;
          if (kindAfterSleep || kindBeforeSleep) return;
        }

        // AgentSession owns the queues. A pending follow-up or steering message
        // is the next turn already; stacking a retry trigger on top of it makes
        // the trigger replay after that turn succeeds (deliverAs followUp).
        if (agent.hasQueuedMessages?.()) return;

        // Drop the error message only now — immediately before the trigger is
        // queued — so an interrupted or abandoned backoff leaves live state as
        // it found it.
        removeErrorFromAgentState(agent);

        try {
          pi.sendMessage(
            {
              customType:
                hiddenTurnKind === "retry"
                  ? RETRY_TRIGGER_CUSTOM_TYPE
                  : CONTINUATION_CUSTOM_TYPE,
              content:
                hiddenTurnKind === "retry"
                  ? "Retry the previous request."
                  : hiddenTurnKind === "empty"
                    ? "Your previous turn contained only thinking and no answer or text. Continue now and produce the actual response, using tools if needed."
                    : "Continue exactly where you left off without repeating content.",
              display: false,
              details: undefined,
            },
            { triggerTurn: true, deliverAs: "followUp" },
          );

          // sendMessage is fire-and-forget, but AgentSession publishes the
          // low-level run synchronously before returning. Prefer the session's
          // own idle wait: the Agent settles as soon as its single run ends,
          // while the session may still be draining queued turns.
          await Promise.resolve();
          if (_session?.waitForIdle) {
            await _session.waitForIdle();
          } else {
            await agent.waitForIdle();
          }
        } catch {
          return;
        }

        // Re-check after prompt: the user may have hit ESC during the
        // prompt, or /new may have fired — don't keep retrying.
        if (
          _userAborted ||
          _sessionGeneration !== myGeneration ||
          _inputGeneration !== myInputGeneration
        )
          return;

        // The hidden AgentSession turn completed. Both errors and output
        // length stops need another turn; all other terminal states are done.
        hiddenTurnKind = getHiddenTurnKind(agent);
        if (!hiddenTurnKind) {
          didRetryComplete = true;
          return;
        }
      }
    } finally {
      // Release the mutex only if this loop still owns it.
      if (_continueGeneration === myGeneration) {
        _safeEmit(
          didRetryComplete ? RETRY_COMPLETED_EVENT : RETRY_CANCELLED_EVENT,
          { retryId: retryLifecycleId },
        );
        _continueInProgress = false;
        _continueGeneration = null;
        _continueInputGeneration = null;
      }
    }
  }

  // Notify the user about a retry attempt via the extension API.
  // ctx.ui.notify is only available inside event handlers, not inside
  // triggerInvisibleContinue. We capture a fresh reference from the
  // most recent handler invocation so it's always current.
  let _notifyFn:
    | ((message: string, level: "info" | "warning" | "error") => void)
    | null = null;

  // Refresh on every handler that carries a ctx — stale references
  // break after session switches (the old ctx becomes invalid).
  pi.on("agent_end", async (_event, ctx) => {
    _notifyFn = (message, level) => ctx.ui.notify(message, level);
  });

  pi.on("turn_end", async (_event, ctx) => {
    if (!_notifyFn) {
      _notifyFn = (message, level) => ctx.ui.notify(message, level);
    }
  });

  function _notifyRetryAttempt(
    attempt: number,
    delayMs: number,
    errorMsg?: string,
  ) {
    if (_notifyFn) {
      const duration = formatDuration(delayMs);
      if (errorMsg && isRateLimitError(errorMsg)) {
        _notifyFn(
          `Rate limit (TPM/RPM) exceeded — retry attempt ${attempt} (waiting ${duration})...`,
          "info",
        );
      } else {
        _notifyFn(`Retry attempt ${attempt} (backoff ${duration})...`, "info");
      }
    }
  }

  function _notifyRetriesExhausted(maxRetries: number) {
    if (_notifyFn) {
      _notifyFn(
        `Retry limit reached (${maxRetries} attempts, none succeeded) — stopping. Check /retry status, or hit Escape / use \`/retry\` to try again manually.`,
        "error",
      );
    }
  }
}
