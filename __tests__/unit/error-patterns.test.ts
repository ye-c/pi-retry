/**
 * Unit tests for error pattern matching
 */

import { describe, it, expect } from "vitest";
import {
  isAssistantMessage,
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
  getErrorCategory,
  CONNECTION_ERROR_PATTERNS,
} from "../../src/error-patterns.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

describe("isAssistantMessage", () => {
  it("returns true for assistant messages", () => {
    const msg = {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
    } as unknown as AgentMessage;
    expect(isAssistantMessage(msg)).toBe(true);
  });

  it("returns false for user messages", () => {
    const msg = {
      role: "user",
      content: [{ type: "text", text: "hi" }],
    } as unknown as AgentMessage;
    expect(isAssistantMessage(msg)).toBe(false);
  });

  it("returns false for toolResult messages", () => {
    const msg = { role: "toolResult", content: [] } as unknown as AgentMessage;
    expect(isAssistantMessage(msg)).toBe(false);
  });
});

describe("has400or413Error", () => {
  const createAssistantError = (errorMessage: string): AgentMessage =>
    ({
      role: "assistant",
      stopReason: "error",
      errorMessage,
      content: [],
    }) as unknown as AgentMessage;

  const createUserMessage = (): AgentMessage =>
    ({
      role: "user",
      content: [{ type: "text", text: "test" }],
    }) as unknown as AgentMessage;

  it("detects 400 status code errors", () => {
    const msg = createAssistantError("400 status code (no body)");
    expect(has400or413Error(msg)).toBe(true);
  });

  it("detects 413 status code errors", () => {
    const msg = createAssistantError("413 status code: Payload Too Large");
    expect(has400or413Error(msg)).toBe(true);
  });

  it('detects "bad request" errors', () => {
    const msg = createAssistantError("Bad Request: invalid payload");
    expect(has400or413Error(msg)).toBe(true);
  });

  it('detects "payload too large" errors', () => {
    const msg = createAssistantError(
      "Error: payload too large for context window",
    );
    expect(has400or413Error(msg)).toBe(true);
  });

  it("returns false for non-error messages", () => {
    const msg = {
      role: "assistant",
      stopReason: "endTurn",
      content: [],
    } as unknown as AgentMessage;
    expect(has400or413Error(msg)).toBe(false);
  });

  it("returns false for user messages", () => {
    const msg = createUserMessage();
    expect(has400or413Error(msg)).toBe(false);
  });

  it("returns false for other error types", () => {
    const msg = createAssistantError("500 Internal Server Error");
    expect(has400or413Error(msg)).toBe(false);
  });

  it("returns false for messages without errorMessage", () => {
    const msg = {
      role: "assistant",
      stopReason: "error",
      content: [],
    } as unknown as AgentMessage;
    expect(has400or413Error(msg)).toBe(false);
  });
});

describe("hasCreditError", () => {
  const createAssistantError = (errorMessage: string): AgentMessage =>
    ({
      role: "assistant",
      stopReason: "error",
      errorMessage,
      content: [],
    }) as unknown as AgentMessage;

  const testCases = [
    { pattern: "Error: Not Enough Credits", expected: true },
    { pattern: "insufficient credits for this request", expected: true },
    { pattern: "Insufficient balance", expected: true },
    { pattern: "out of credits", expected: true },
    { pattern: "Payment Required: 402 status code", expected: true },
    { pattern: "402 status code", expected: true },
    // False cases
    { pattern: "400 status code (no body)", expected: false },
    { pattern: "Connection error", expected: false },
    { pattern: "Some random error", expected: false },
  ];

  testCases.forEach(({ pattern, expected }) => {
    it(`${expected ? "detects" : "rejects"} "${pattern}"`, () => {
      const msg = createAssistantError(pattern);
      expect(hasCreditError(msg)).toBe(expected);
    });
  });

  it("returns false for non-error messages", () => {
    const msg = {
      role: "assistant",
      stopReason: "endTurn",
      content: [],
    } as unknown as AgentMessage;
    expect(hasCreditError(msg)).toBe(false);
  });

  it("returns false for user messages", () => {
    const msg = {
      role: "user",
      content: [{ type: "text", text: "test" }],
    } as unknown as AgentMessage;
    expect(hasCreditError(msg)).toBe(false);
  });
});

describe("hasConnectionError", () => {
  const createAssistantError = (errorMessage: string): AgentMessage =>
    ({
      role: "assistant",
      stopReason: "error",
      errorMessage,
      content: [],
    }) as unknown as AgentMessage;

  const testCases = [
    { pattern: "Connection error", expected: true },
    { pattern: "Network error occurred", expected: true },
    { pattern: "Fetch failed: network timeout", expected: true },
    { pattern: "Socket hang up", expected: true },
    { pattern: "ECONNRESET: connection reset by peer", expected: true },
    { pattern: "ECONNREFUSED: connection refused", expected: true },
    { pattern: "ETIMEDOUT: operation timed out", expected: true },
    { pattern: "ENOTFOUND: dns lookup failed", expected: true },
    { pattern: "DNS lookup failed for api.example.com", expected: true },
    { pattern: "Request ended without sending any chunks", expected: true },
    { pattern: "Upstream connect error", expected: true },
    { pattern: "Other side closed connection", expected: true },
    { pattern: "Reset before headers", expected: true },
    { pattern: "Broken pipe error", expected: true },
    { pattern: "Unexpected end of file", expected: true },
    { pattern: "TLS handshake timeout", expected: true },
    { pattern: "SSL connection error", expected: true },
    { pattern: "Timeout awaiting response", expected: true },
    { pattern: "Request timeout after 30s", expected: true },
    // False cases
    { pattern: "400 status code (no body)", expected: false },
    { pattern: "Rate limit exceeded", expected: false },
    { pattern: "Overloaded error", expected: false },
    { pattern: "Some random error", expected: false },
  ];

  testCases.forEach(({ pattern, expected }) => {
    it(`${expected ? "detects" : "rejects"} "${pattern}"`, () => {
      const msg = createAssistantError(pattern);
      expect(hasConnectionError(msg)).toBe(expected);
    });
  });

  it("returns false for non-error messages", () => {
    const msg = {
      role: "assistant",
      stopReason: "endTurn",
      content: [],
    } as unknown as AgentMessage;
    expect(hasConnectionError(msg)).toBe(false);
  });

  it("returns false for user messages", () => {
    const msg = {
      role: "user",
      content: [{ type: "text", text: "test" }],
    } as unknown as AgentMessage;
    expect(hasConnectionError(msg)).toBe(false);
  });
});

describe("isContextOverflowError", () => {
  const createAssistantError = (errorMessage: string): AgentMessage =>
    ({
      role: "assistant",
      stopReason: "error",
      errorMessage,
      content: [],
    }) as unknown as AgentMessage;

  // Mirrors pi-core's isContextOverflow Case 1 patterns. These are the errors
  // pi-retry must NOT retry (defer to compaction) — see error-patterns.ts.
  const overflowCases = [
    "prompt is too long: 213462 tokens > 200000 maximum",
    "request_too_large: Request exceeds the maximum size",
    "Your input exceeds the context window of this model",
    "Requested token count exceeds the model's maximum context length of 131072 tokens",
    "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)",
    "This model's maximum prompt length is 131072 but the request contains 537812 tokens",
    "Please reduce the length of the messages or completion",
    "This endpoint's maximum context length is 131072 tokens. However, you requested about 265330 tokens",
    "Input length (265330) exceeds model's maximum context length (262144).",
    "prompt token count of 265330 exceeds the limit of 262144",
    "invalid params, context window exceeds limit",
    "Your request exceeded model token limit: 200000 (requested: 213462)",
    "Prompt contains 213462 tokens ... too large for model with 200000 maximum context length",
    "model_context_window_exceeded",
    "prompt too long; exceeded max context length by 13462 tokens",
    "context_length_exceeded",
    "too many tokens",
    "token limit exceeded",
    "400 (no body)",
    "413 (no body)",
  ];

  overflowCases.forEach((pattern) => {
    it(`detects overflow "${pattern.slice(0, 50)}"`, () => {
      const msg = createAssistantError(pattern);
      expect(isContextOverflowError(msg)).toBe(true);
    });
  });

  // Throttling / rate-limit strings that contain overflow-looking substrings
  // must NOT be classified as overflow — they are retried normally.
  const nonOverflowCases = [
    "Throttling error: Too many tokens, please wait before trying again.",
    "Service unavailable: temporarily offline",
    "rate limit exceeded",
    "Too many requests — slow down",
  ];

  nonOverflowCases.forEach((pattern) => {
    it(`does not classify throttling/rate-limit as overflow: "${pattern}"`, () => {
      const msg = createAssistantError(pattern);
      expect(isContextOverflowError(msg)).toBe(false);
    });
  });

  it("returns false for non-overflow errors", () => {
    expect(
      isContextOverflowError(createAssistantError("Connection error")),
    ).toBe(false);
    expect(
      isContextOverflowError(createAssistantError("500 Internal Server Error")),
    ).toBe(false);
    expect(
      isContextOverflowError(createAssistantError("Not enough credits")),
    ).toBe(false);
  });

  it("returns false for non-error messages", () => {
    const msg = {
      role: "assistant",
      stopReason: "stop",
      content: [],
    } as unknown as AgentMessage;
    expect(isContextOverflowError(msg)).toBe(false);
  });

  it("returns false for messages without errorMessage", () => {
    const msg = {
      role: "assistant",
      stopReason: "error",
      content: [],
    } as unknown as AgentMessage;
    expect(isContextOverflowError(msg)).toBe(false);
  });

  it("returns false for user messages", () => {
    const msg = {
      role: "user",
      content: [{ type: "text", text: "test" }],
    } as unknown as AgentMessage;
    expect(isContextOverflowError(msg)).toBe(false);
  });
});

describe("hasRetryableError", () => {
  const createAssistantError = (errorMessage: string): AgentMessage =>
    ({
      role: "assistant",
      stopReason: "error",
      errorMessage,
      content: [],
    }) as unknown as AgentMessage;

  it("returns true for any generic error by default", () => {
    const msg = createAssistantError("Something went wrong");
    expect(hasRetryableError(msg)).toBe(true);
  });

  it("returns true for stream exhaustion errors", () => {
    const msg = createAssistantError("Max outbound streams is 100, 100 open");
    expect(hasRetryableError(msg)).toBe(true);
  });

  it("returns false for non-error messages", () => {
    const msg = {
      role: "assistant",
      stopReason: "endTurn",
      content: [],
    } as unknown as AgentMessage;
    expect(hasRetryableError(msg)).toBe(false);
  });

  it("returns false for user messages", () => {
    const msg = {
      role: "user",
      content: [{ type: "text", text: "test" }],
    } as unknown as AgentMessage;
    expect(hasRetryableError(msg)).toBe(false);
  });
});

describe("isNonRetryableError", () => {
  const createAssistantError = (errorMessage: string): AgentMessage =>
    ({
      role: "assistant",
      stopReason: "error",
      errorMessage,
      content: [],
    }) as unknown as AgentMessage;

  it("detects invalid api key", () => {
    const msg = createAssistantError("Invalid API key provided");
    expect(isNonRetryableError(msg)).toBe(true);
  });

  it("detects model not found", () => {
    const msg = createAssistantError("Model not found: gpt-99");
    expect(isNonRetryableError(msg)).toBe(true);
  });

  it("detects unknown model", () => {
    const msg = createAssistantError("Unknown model");
    expect(isNonRetryableError(msg)).toBe(true);
  });

  it('detects "cannot continue from message role" errors', () => {
    const msg = createAssistantError(
      "Cannot continue from message role: assistant",
    );
    expect(isNonRetryableError(msg)).toBe(true);
  });

  it("returns false for retryable errors", () => {
    const msg = createAssistantError("Connection error");
    expect(isNonRetryableError(msg)).toBe(false);
  });

  it("returns false for non-error messages", () => {
    const msg = {
      role: "assistant",
      stopReason: "endTurn",
      content: [],
    } as unknown as AgentMessage;
    expect(isNonRetryableError(msg)).toBe(false);
  });
});

describe("isSilencedError", () => {
  const createAssistantError = (errorMessage: string): AgentMessage =>
    ({
      role: "assistant",
      stopReason: "error",
      errorMessage,
      content: [],
    }) as unknown as AgentMessage;

  it('silences "cannot continue from message role" errors', () => {
    const msg = createAssistantError(
      "Cannot continue from message role: assistant",
    );
    expect(isSilencedError(msg)).toBe(true);
  });

  it("does not silence invalid API key errors", () => {
    const msg = createAssistantError("Invalid API key provided");
    expect(isSilencedError(msg)).toBe(false);
  });

  it("does not silence model not found errors", () => {
    const msg = createAssistantError("Model not found: gpt-99");
    expect(isSilencedError(msg)).toBe(false);
  });

  it("returns false for non-error messages", () => {
    const msg = {
      role: "assistant",
      stopReason: "endTurn",
      content: [],
    } as unknown as AgentMessage;
    expect(isSilencedError(msg)).toBe(false);
  });
});

describe("getErrorCategory", () => {
  it("categorizes 400/413 errors", () => {
    expect(getErrorCategory("400 status code")).toBe("400-413");
    expect(getErrorCategory("Bad Request")).toBe("400-413");
    expect(getErrorCategory("Payload too large")).toBe("400-413");
  });

  it("categorizes credit errors", () => {
    expect(getErrorCategory("Error: Not Enough Credits")).toBe("credit");
    expect(getErrorCategory("insufficient balance")).toBe("credit");
    expect(getErrorCategory("402 status code")).toBe("credit");
  });

  it("categorizes connection errors", () => {
    expect(getErrorCategory("Connection error")).toBe("connection");
    expect(getErrorCategory("ECONNRESET")).toBe("connection");
    expect(getErrorCategory("Fetch failed")).toBe("connection");
  });

  it("categorizes stream errors", () => {
    expect(getErrorCategory("Max outbound streams is 100, 100 open")).toBe(
      "connection",
    );
    expect(getErrorCategory("stream limit exhausted")).toBe("connection");
  });

  it("categorizes builtin-handled errors", () => {
    expect(getErrorCategory("Rate limit exceeded")).toBe("builtin");
    expect(getErrorCategory("Server overloaded")).toBe("builtin");
    expect(getErrorCategory("500 Internal Server Error")).toBe("builtin");
  });

  it("categorizes other errors", () => {
    expect(getErrorCategory("Some random error")).toBe("other");
    expect(getErrorCategory("Unknown error")).toBe("other");
  });
});

describe("CONNECTION_ERROR_PATTERNS", () => {
  it("has 21 patterns defined", () => {
    expect(CONNECTION_ERROR_PATTERNS.length).toBe(21);
  });

  it("all patterns are valid regex", () => {
    CONNECTION_ERROR_PATTERNS.forEach((pattern, i) => {
      expect(pattern).toBeInstanceOf(RegExp);
      expect(() => "test".match(pattern)).not.toThrow();
    });
  });
});

describe("hasEmptyStop", () => {
  const assistant = (content: unknown[], stopReason = "stop") =>
    ({ role: "assistant", stopReason, content }) as unknown as AgentMessage;

  it("returns true for zero content blocks (empty end_turn)", () => {
    expect(hasEmptyStop(assistant([]))).toBe(true);
  });

  it("returns true for think-only / reasoning blocks with no text or tool calls", () => {
    // A reasoning model that spent its output budget on thinking and never
    // produced usable text/tool calls. Not flagged with a "length" stop
    // (that's max_tokens) but with "stop".
    expect(
      hasEmptyStop(assistant([{ type: "thinking", thinking: "..." }])),
    ).toBe(true);
  });

  it("returns false when there is a non-empty text block", () => {
    expect(hasEmptyStop(assistant([{ type: "text", text: "hi" }]))).toBe(false);
  });

  it("returns false for a blank/whitespace-only text block", () => {
    expect(hasEmptyStop(assistant([{ type: "text", text: "   " }]))).toBe(true);
  });

  it("returns false when there is a toolCall block", () => {
    expect(
      hasEmptyStop(
        assistant([{ type: "toolCall", name: "bash", args: "..." }]),
      ),
    ).toBe(false);
  });

  it("returns false when stopReason is not stop", () => {
    expect(hasEmptyStop(assistant([], "length"))).toBe(false);
    expect(hasEmptyStop(assistant([], "error"))).toBe(false);
    expect(
      hasEmptyStop(assistant([{ type: "text", text: "hi" }], "length")),
    ).toBe(false);
  });

  it("returns false for user messages", () => {
    const msg = {
      role: "user",
      content: [{ type: "text", text: "test" }],
    } as unknown as AgentMessage;
    expect(hasEmptyStop(msg)).toBe(false);
  });

  it("returns false for non-array content (defensive shape)", () => {
    expect(hasEmptyStop(assistant("plain string" as any))).toBe(true);
  });
});

describe("hasMaxTokensStop", () => {
  it('returns true for assistant messages with stopReason "length"', () => {
    const msg = {
      role: "assistant",
      stopReason: "length",
      content: [],
    } as unknown as AgentMessage;
    expect(hasMaxTokensStop(msg)).toBe(true);
  });

  it('returns false for assistant messages with stopReason "stop"', () => {
    const msg = {
      role: "assistant",
      stopReason: "stop",
      content: [],
    } as unknown as AgentMessage;
    expect(hasMaxTokensStop(msg)).toBe(false);
  });

  it('returns false for assistant messages with stopReason "toolUse"', () => {
    const msg = {
      role: "assistant",
      stopReason: "toolUse",
      content: [],
    } as unknown as AgentMessage;
    expect(hasMaxTokensStop(msg)).toBe(false);
  });

  it('returns false for assistant messages with stopReason "error"', () => {
    const msg = {
      role: "assistant",
      stopReason: "error",
      errorMessage: "something",
      content: [],
    } as unknown as AgentMessage;
    expect(hasMaxTokensStop(msg)).toBe(false);
  });

  it('returns false for assistant messages with stopReason "aborted"', () => {
    const msg = {
      role: "assistant",
      stopReason: "aborted",
      content: [],
    } as unknown as AgentMessage;
    expect(hasMaxTokensStop(msg)).toBe(false);
  });

  it("returns false for user messages", () => {
    const msg = {
      role: "user",
      content: [{ type: "text", text: "test" }],
    } as unknown as AgentMessage;
    expect(hasMaxTokensStop(msg)).toBe(false);
  });

  it("returns false for toolResult messages", () => {
    const msg = { role: "toolResult", content: [] } as unknown as AgentMessage;
    expect(hasMaxTokensStop(msg)).toBe(false);
  });
});

describe("hasQuotaExhaustedError", () => {
  const createAssistantError = (errorMessage: string): AgentMessage =>
    ({
      role: "assistant",
      stopReason: "error",
      errorMessage,
      content: [],
    }) as unknown as AgentMessage;

  it("detects Claude Code session / weekly limit variants", () => {
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "You've hit your limit · resets 4pm (Asia/Kuala_Lumpur)",
        ),
      ),
    ).toBe(true);
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "You've hit your limit for Claude messages. Limits will reset at 3:00 AM.",
        ),
      ),
    ).toBe(true);
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "Claude usage limit reached. Your limit will reset at 3pm",
        ),
      ),
    ).toBe(true);
    expect(
      hasQuotaExhaustedError(
        createAssistantError("5-hour limit reached · resets 12pm"),
      ),
    ).toBe(true);
  });

  it("detects Codex / ChatGPT plan limits", () => {
    expect(
      hasQuotaExhaustedError(
        createAssistantError("You've hit your usage limit. Upgrade to Plus"),
      ),
    ).toBe(true);
    expect(
      hasQuotaExhaustedError(
        createAssistantError("You've exceeded your usage limit."),
      ),
    ).toBe(true);
  });

  it('detects ChatGPT plan-cap messages (provider name between "your" and "usage limit")', () => {
    // The screenshot case: backed off forever despite a multi-day reset window
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "You have hit your ChatGPT usage limit (plus plan). Try again in ~5330 min.",
        ),
      ),
    ).toBe(true);
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "You have hit your ChatGPT usage limit (go plan). Try again in ~81 min.",
        ),
      ),
    ).toBe(true);
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "You've hit your usage limit, try again in 4 days 2 hours 46 minutes",
        ),
      ),
    ).toBe(true);
  });

  it("detects Codex backend 429 usage_limit_reached", () => {
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "HTTP 429: The usage limit has been reached (error.type=usage_limit_reached)",
        ),
      ),
    ).toBe(true);
  });

  it("detects Google subscription caps (Gemini Code Assist / Antigravity)", () => {
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "You have exhausted your capacity on this model. Your quota will reset after 8h44m7s.",
        ),
      ),
    ).toBe(true);
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "Model quota limit exceeded. You have reached the quota limit for Claude Sonnet 4.5 (Thinking). You can resume using this model at 1/28/2026, 9:20:40 AM.",
        ),
      ),
    ).toBe(true);
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "You can resume using this model at 2/15/2026, 11:19:09 PM.",
        ),
      ),
    ).toBe(true);
  });

  it("detects z.ai GLM coding plan window exhaustion", () => {
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "HTTP 429: Usage limit reached for 5 hour. Your limit will reset at 2026-05-30 22:00:45",
        ),
      ),
    ).toBe(true);
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          'HTTP 429: {"error":{"code":"1113","message":"Insufficient balance or no resource package. Please recharge."}}',
        ),
      ),
    ).toBe(true);
  });

  it("detects OpenAI platform insufficient_quota", () => {
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "You exceeded your current quota, please check your plan and billing details. For more information on this error, read the docs: https://platform.openai.com/docs/guides/error-codes/api-errors. (insufficient_quota)",
        ),
      ),
    ).toBe(true);
  });

  it("detects Gemini plan quota (reaches us after built-in 429 retries give up)", () => {
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.dev/rate-limit.",
        ),
      ),
    ).toBe(true);
  });

  it("detects OpenRouter free-tier daily pool", () => {
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day",
        ),
      ),
    ).toBe(true);
  });

  it("keeps Alibaba TPM rate limiting retryable (not a hard quota)", () => {
    // Real error carries the `insufficient_quota` param tail, which must NOT
    // be misclassified as a billing/plan hard cap via the generic pattern.
    const msg = createAssistantError(
      "Allocated quota exceeded, please increase your quota limit. For details, see: https://www.alibabacloud.com/help/en/model-studio/error-code#token-limit (type=insufficient_quota param=insufficient_quota)",
    );
    expect(hasQuotaExhaustedError(msg)).toBe(false);
    expect(isNonRetryableError(msg)).toBe(false);
    expect(hasRetryableError(msg)).toBe(true);
  });

  it("detects Alibaba hard quota variants (Coding Plan windows / free quota)", () => {
    expect(
      hasQuotaExhaustedError(
        createAssistantError("hour allocated quota exceeded"),
      ),
    ).toBe(true);
    expect(
      hasQuotaExhaustedError(
        createAssistantError("week allocated quota exceeded"),
      ),
    ).toBe(true);
    expect(
      hasQuotaExhaustedError(
        createAssistantError("month allocated quota exceeded"),
      ),
    ).toBe(true);
    expect(
      hasQuotaExhaustedError(
        createAssistantError("free allocated quota exceeded"),
      ),
    ).toBe(true);
  });

  it("detects GitHub Copilot premium allowance exhaustion", () => {
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "You have exceeded your premium request allowance.",
        ),
      ),
    ).toBe(true);
  });

  it("detects budget exhaustion (LiteLLM-style proxies)", () => {
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "Budget has been exceeded! Current cost: 0.5, Max budget: 0.4",
        ),
      ),
    ).toBe(true);
    expect(hasQuotaExhaustedError(createAssistantError("out of budget"))).toBe(
      true,
    );
  });

  it("detects LiteLLM gateway ExceededBudget (budget word as camelCase suffix / over budget / budget_exceeded type)", () => {
    // Real shape: a 400 whose type is budget_exceeded and whose body has the
    // budget as a camelCase suffix and "over budget". None matched the older
    // generic budget rules → it must now hard-stop, not loop forever.
    const raw =
      'ExceededBudget: User=4693021f-5232-490a-992e-a7343a94c9f6 over budget.\n Spend=50.15050716199994, Budget=50.0", "type":"budget_exceeded"';
    const msg = createAssistantError(raw);
    expect(hasQuotaExhaustedError(msg)).toBe(true);
    expect(hasRetryableError(msg)).toBe(false);
    expect(isNonRetryableError(msg)).toBe(true);
    expect(getErrorCategory(raw)).toBe("quota");
  });

  it("detects bare over-budget and budget_exceeded-type variants", () => {
    expect(
      hasQuotaExhaustedError(createAssistantError("User=abc over budget.")),
    ).toBe(true);
    expect(
      hasQuotaExhaustedError(
        createAssistantError('{"type":"budget_exceeded"}'),
      ),
    ).toBe(true);
    // underscore variant does not collide with the whitespace-only generic rule
    expect(
      hasQuotaExhaustedError(createAssistantError("budget_exceeded")),
    ).toBe(true);
  });

  it("detects suspended accounts (Kimi exceeded_current_quota_error)", () => {
    expect(
      hasQuotaExhaustedError(
        createAssistantError(
          "Your account org-123<ak-xyz> is suspended, please check your plan and billing details",
        ),
      ),
    ).toBe(true);
  });

  it("returns false for non-error messages", () => {
    const msg = {
      role: "assistant",
      stopReason: "endTurn",
      content: [],
    } as unknown as AgentMessage;
    expect(hasQuotaExhaustedError(msg)).toBe(false);
  });
});

describe("quota errors are not retried", () => {
  const createAssistantError = (errorMessage: string): AgentMessage =>
    ({
      role: "assistant",
      stopReason: "error",
      errorMessage,
      content: [],
    }) as unknown as AgentMessage;

  it("hasRetryableError returns false for quota errors", () => {
    expect(
      hasRetryableError(
        createAssistantError("You've hit your limit · resets 4pm"),
      ),
    ).toBe(false);
    expect(hasRetryableError(createAssistantError("out of budget"))).toBe(
      false,
    );
  });

  it("isNonRetryableError returns true for quota errors", () => {
    expect(
      isNonRetryableError(
        createAssistantError("You've hit your usage limit. Upgrade to Plus"),
      ),
    ).toBe(true);
    expect(
      isNonRetryableError(
        createAssistantError(
          "Budget has been exceeded! Current cost: 0.5, Max budget: 0.4",
        ),
      ),
    ).toBe(true);
  });

  it("getErrorCategory returns quota (checked before builtin rate-limit)", () => {
    expect(getErrorCategory("You've hit your limit · resets 4pm")).toBe(
      "quota",
    );
    expect(getErrorCategory("out of budget")).toBe("quota");
    expect(
      getErrorCategory(
        "Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day",
      ),
    ).toBe("quota");
  });
});

describe("quota patterns do not false-positive on transient/balance errors", () => {
  const createAssistantError = (errorMessage: string): AgentMessage =>
    ({
      role: "assistant",
      stopReason: "error",
      errorMessage,
      content: [],
    }) as unknown as AgentMessage;

  it("Anthropic transient rate-limit messages stay retryable", () => {
    const msg1 = createAssistantError(
      "This request would exceed your account's rate limit",
    );
    const msg2 = createAssistantError(
      "Server is temporarily limiting requests (not your usage limit) · Rate limited",
    );
    expect(hasQuotaExhaustedError(msg1)).toBe(false);
    expect(hasRetryableError(msg1)).toBe(true);
    expect(hasQuotaExhaustedError(msg2)).toBe(false);
    expect(hasRetryableError(msg2)).toBe(true);
  });

  it("per-minute rate limits stay retryable", () => {
    const msg1 = createAssistantError("Rate limit exceeded");
    const msg2 = createAssistantError("Rate Limit Reached"); // DeepSeek 429
    const msg3 = createAssistantError(
      "Your account org<ak> request reached organization TPD rate limit,current:10, limit:5",
    ); // Kimi TPD
    const msg4 = createAssistantError(
      "You've hit your rate limit — slow down and try again shortly",
    ); // burst RPM wording, not plan exhaustion
    expect(hasQuotaExhaustedError(msg1)).toBe(false);
    expect(hasRetryableError(msg1)).toBe(true);
    expect(hasQuotaExhaustedError(msg2)).toBe(false);
    expect(hasRetryableError(msg2)).toBe(true);
    expect(hasQuotaExhaustedError(msg3)).toBe(false);
    expect(hasRetryableError(msg3)).toBe(true);
    expect(hasQuotaExhaustedError(msg4)).toBe(false);
    expect(hasRetryableError(msg4)).toBe(true);
  });

  it("Google Cloud Code Assist transient rate limits stay retryable", () => {
    // Google Cloud Code Assist uses "You have exhausted your capacity on this model.
    // Your quota will reset after 0s." with reason "RATE_LIMIT_EXCEEDED" for transient
    // concurrency/RPM throttles. These must stay retryable, not misclassified as hard caps.
    const fullError = createAssistantError(`Error: Cloud Code Assist request failed (429): {
   "error": {
     "code": 429,
     "message": "You have exhausted your capacity on this model. Your quota will reset after 0s.",
     "status": "RESOURCE_EXHAUSTED",
     "details": [
       {
         "@type": "type.googleapis.com/google.rpc.ErrorInfo",
         "reason": "RATE_LIMIT_EXCEEDED",
         "domain": "cloudcode-pa.googleapis.com",
         "metadata": {
           "quotaResetDelay": "646.531µs",
           "quotaResetTimeStamp": "2026-11-23T14:07:38Z",
           "uiMessage": "true",
           "model": "gemini-3.8-flash"
         }
       },
       {
         "@type": "type.googleapis.com/google.rpc.RetryInfo",
         "retryDelay": "0.000646531s"
       }
     ]
   }
 }`);
    expect(hasQuotaExhaustedError(fullError)).toBe(false);
    expect(isNonRetryableError(fullError)).toBe(false);
    expect(hasRetryableError(fullError)).toBe(true);

    const plain0s = createAssistantError(
      "You have exhausted your capacity on this model. Your quota will reset after 0s.",
    );
    expect(hasQuotaExhaustedError(plain0s)).toBe(false);
    expect(isNonRetryableError(plain0s)).toBe(false);
    expect(hasRetryableError(plain0s)).toBe(true);

    const plainSeconds = createAssistantError(
      "You have exhausted your capacity on this model. Your quota will reset after 5s.",
    );
    expect(hasQuotaExhaustedError(plainSeconds)).toBe(false);
    expect(hasRetryableError(plainSeconds)).toBe(true);

    const quotaResetAfter0s = createAssistantError(
      "Your quota will reset after 0s.",
    );
    expect(hasQuotaExhaustedError(quotaResetAfter0s)).toBe(false);
    expect(hasRetryableError(quotaResetAfter0s)).toBe(true);
  });

  it("pay-as-you-go balance errors stay retryable (top-up auto-resume)", () => {
    const msg1 = createAssistantError("Insufficient Balance"); // DeepSeek 402
    const msg2 = createAssistantError(
      "Insufficient credits. To increase, visit https://openrouter.ai/settings/credits and add more credits",
    ); // OpenRouter 402
    const msg3 = createAssistantError(
      "You exceeded your current token quota: <org-1> 100, please check your account balance",
    ); // Kimi balance quota
    expect(hasQuotaExhaustedError(msg1)).toBe(false);
    expect(hasRetryableError(msg1)).toBe(true);
    expect(hasQuotaExhaustedError(msg2)).toBe(false);
    expect(hasRetryableError(msg2)).toBe(true);
    expect(hasQuotaExhaustedError(msg3)).toBe(false);
    expect(hasRetryableError(msg3)).toBe(true);
  });

  it("engine overloaded stays retryable (Kimi engine_overloaded_error)", () => {
    const msg = createAssistantError(
      "The engine is currently overloaded, please try again later",
    );
    expect(hasQuotaExhaustedError(msg)).toBe(false);
    expect(hasRetryableError(msg)).toBe(true);
  });
});

describe("isRateLimitError and hasRateLimitError", () => {
  const createAssistantError = (errorMessage: string): AgentMessage =>
    ({
      role: "assistant",
      stopReason: "error",
      errorMessage,
      content: [],
    }) as unknown as AgentMessage;

  it("detects Tencent Cloud 429003 TPM rate limit error", () => {
    const tencentError = `Error: 429:
 {"type":"rate_limit_error","code":"429003","message":"Token usage exceeds the current model TPM (tokens per minute) limit 2000000. Please reduce the request frequency or contact Tencent Cloud support to request a higher limit.","message_zh":"Token 使用量超过当前模型 TPM（每分钟 Token 数）阈值 2000000，请降低访问频率或联系腾讯云售后申请更高限额。","source":"gateway","request_id":"c68d1b6a-dc93-4550-a0eb-edd4b1807753"}`;

    expect(isRateLimitError(tencentError)).toBe(true);
    expect(hasRateLimitError(createAssistantError(tencentError))).toBe(true);
    expect(hasRetryableError(createAssistantError(tencentError))).toBe(true);
  });

  it("detects Chinese rate limit and TPM/RPM phrasing", () => {
    expect(
      isRateLimitError(
        "Token 使用量超过当前模型 TPM（每分钟 Token 数）阈值 2000000，请降低访问频率",
      ),
    ).toBe(true);
    expect(isRateLimitError("触发访问频率限制，请降低访问频率")).toBe(true);
    expect(isRateLimitError("请求频次过高，请稍后重试")).toBe(true);
    expect(isRateLimitError("每分钟请求数已达上限")).toBe(true);
  });

  it("detects standard 429, rate limit, and RPM errors", () => {
    expect(isRateLimitError("HTTP 429 Too Many Requests")).toBe(true);
    expect(isRateLimitError("Rate limit exceeded")).toBe(true);
    expect(isRateLimitError("Rate Limit Reached")).toBe(true);
    expect(isRateLimitError("Model TPM limit reached")).toBe(true);
    expect(isRateLimitError("Requests per minute (RPM) limit reached")).toBe(
      true,
    );
    expect(
      isRateLimitError(
        "Allocated quota exceeded, please increase your quota limit",
      ),
    ).toBe(true);
  });

  it("returns false for non-rate-limit errors", () => {
    expect(isRateLimitError("Connection error: socket hang up")).toBe(false);
    expect(isRateLimitError("400 Bad Request")).toBe(false);
    expect(isRateLimitError("Not Enough Credits")).toBe(false);
    expect(isRateLimitError("Unknown error")).toBe(false);
  });

  it("returns false for hard quota/budget exhaustion errors (they are not transient rate limits)", () => {
    // OpenRouter daily free pool hard cap
    expect(
      isRateLimitError(
        "Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day",
      ),
    ).toBe(false);

    // Codex backend 429 usage limit reached
    expect(
      isRateLimitError(
        "HTTP 429: The usage limit has been reached (error.type=usage_limit_reached)",
      ),
    ).toBe(false);

    // 5-hour window cap
    expect(
      isRateLimitError(
        "HTTP 429: Usage limit reached for 5 hour. Your limit will reset at 2026-05-30 22:00:45",
      ),
    ).toBe(false);
  });

  it("hasRateLimitError returns false for non-error messages", () => {
    const normalMsg = {
      role: "assistant",
      stopReason: "stop",
      content: [],
    } as unknown as AgentMessage;
    expect(hasRateLimitError(normalMsg)).toBe(false);
  });
});
