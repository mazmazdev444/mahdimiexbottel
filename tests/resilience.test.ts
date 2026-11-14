import { describe, expect, it } from "bun:test";
import { sanitizeApiKey, CONFIG } from "../src/config";
import {
  isKeyAvailable,
  markKeyCooldown,
  markKeyDead,
  isKeyDead,
  resetDeadKeys,
  maskApiKey,
  getActiveGeminiKey,
  withRetry,
  isApiKeyError,
  sanitizeErrorMessage,
} from "../src/services/resilience";
import {
  markModelCooldown,
  resetModelCooldown,
  isModelInCooldown,
  modelCooldowns,
  getModelCandidateChain,
  pruneMultimodalHistory,
  setAiClientFactory,
  resetAiClientFactory,
  setGeminiModelTimeoutMs,
  resetGeminiModelTimeoutMs,
  setGeminiMessageBudgetMs,
  resetGeminiMessageBudgetMs,
  GEMINI_MODEL_TIMEOUT_MS,
  INITIAL_COOLDOWN_MS,
  MAX_COOLDOWN_MS,
  BUDGET_EXCEEDED_MESSAGE,
  askGemini,
  getCanonicalModelName,
  unsupportedThinkingModels,
  resetUnsupportedThinkingModels,
  loggedThinkingModels,
} from "../src/services/ai";
import { setSetting, getSetting, deleteSetting } from "../src/db";

describe("resilience service", () => {
  describe("API key cooldown management", () => {
    it("should report fresh key as available", () => {
      expect(isKeyAvailable("test_key_12345")).toBe(true);
    });

    it("should mark key as unavailable during cooldown", () => {
      const key = "test_key_cooldown_abc";
      markKeyCooldown(key, 5000);
      expect(isKeyAvailable(key)).toBe(false);
    });

    it("should default to 60,000ms (60 seconds) cooldown", () => {
      const key = "test_key_default_60s";
      markKeyCooldown(key);
      expect(isKeyAvailable(key)).toBe(false);
    });

    it("getActiveGeminiKey should prioritize available keys and skip cooling down keys", () => {
      const origKeys = [...CONFIG.GEMINI_API_KEYS];
      CONFIG.GEMINI_API_KEYS = ["KeyCoolingDown111", "KeyAvailable222"];
      markKeyCooldown("KeyCoolingDown111", 60000);

      const picked = getActiveGeminiKey();
      expect(picked).toBe("KeyAvailable222");

      CONFIG.GEMINI_API_KEYS = origKeys;
    });
  });

  describe("withRetry", () => {
    it("should return result on first successful attempt", async () => {
      let attempts = 0;
      const res = await withRetry(async (attempt) => {
        attempts = attempt;
        return "success";
      }, 3, 10);
      expect(res).toBe("success");
      expect(attempts).toBe(1);
    });

    it("should retry on network / 429 error and succeed", async () => {
      let attempts = 0;
      const res = await withRetry(async (attempt) => {
        attempts = attempt;
        if (attempt === 1) {
          const err: any = new Error("429 Too Many Requests");
          err.status = 429;
          throw err;
        }
        return "recovered";
      }, 3, 10);
      expect(res).toBe("recovered");
      expect(attempts).toBe(2);
    });

    it("should immediately throw non-retryable error without retrying", async () => {
      let attempts = 0;
      try {
        await withRetry(async (attempt) => {
          attempts = attempt;
          const err: any = new Error("Bad Request 400");
          err.status = 400;
          throw err;
        }, 3, 10);
      } catch (err: any) {
        expect(err.status).toBe(400);
      }
      expect(attempts).toBe(1);
    });
  });

  describe("API key sanitization & dead key quarantine (401 / API_KEY_INVALID)", () => {
    it("should sanitize API keys: trim, strip quotes, and filter empty/placeholder strings", () => {
      expect(sanitizeApiKey(' "AIzaSyTest123" ')).toBe("AIzaSyTest123");
      expect(sanitizeApiKey("'AIzaSySingleQuote'")).toBe("AIzaSySingleQuote");
      expect(sanitizeApiKey("«AIzaSyTypoQuote»")).toBe("AIzaSyTypoQuote");
      expect(sanitizeApiKey("your_api_key_here")).toBe("");
      expect(sanitizeApiKey("placeholder")).toBe("");
      expect(sanitizeApiKey("   ")).toBe("");
      expect(sanitizeApiKey("123")).toBe(""); // too short
    });

    it("should strip hidden newlines, carriage returns, BOM and zero-width characters", () => {
      expect(sanitizeApiKey("AIzaSyValidKeyWithNewlines\r\n")).toBe("AIzaSyValidKeyWithNewlines");
      expect(sanitizeApiKey("\r\nAIzaSyValidKeyPrefix\r\n")).toBe("AIzaSyValidKeyPrefix");
      expect(sanitizeApiKey("﻿AIzaSyWithBOM​‌")).toBe("AIzaSyWithBOM");
      expect(sanitizeApiKey("`AIzaSyWithBacktick`")).toBe("AIzaSyWithBacktick");
      expect(sanitizeApiKey("“AIzaSyCurlyQuotes”")).toBe("AIzaSyCurlyQuotes");
    });

    it("should reject API keys with inner whitespace, control characters, or non-ASCII characters", () => {
      expect(sanitizeApiKey("AIzaSy Key With Spaces")).toBe("");
      expect(sanitizeApiKey("AIzaSyKey\x00NullByte")).toBe("");
      expect(sanitizeApiKey("AIzaSyKeyکلیدفارسی")).toBe("");
      expect(sanitizeApiKey("undefined")).toBe("");
      expect(sanitizeApiKey("null")).toBe("");
      expect(sanitizeApiKey("none")).toBe("");
    });

    it("should mark revoked / 401 API keys as permanently dead in memory", () => {
      const badKey = "AIzaSyBadRevokedKey999";
      expect(isKeyDead(badKey)).toBe(false);
      markKeyDead(badKey);
      expect(isKeyDead(badKey)).toBe(true);
      expect(isKeyAvailable(badKey)).toBe(false);
    });

    it("should mask API keys for safe logging without leaking secrets", () => {
      expect(maskApiKey("AIzaSyD5TestSecretKey1234")).toBe("AIza...1234");
      expect(maskApiKey("short")).toBe("***");
      expect(maskApiKey("")).toBe("***");
    });

    it("getActiveGeminiKey should rotate to healthy keys and skip dead keys", () => {
      resetDeadKeys();
      const origKeys = [...CONFIG.GEMINI_API_KEYS];
      CONFIG.GEMINI_API_KEYS = ["AIzaKeyValidOne123", "AIzaKeyDeadTwo456", "AIzaKeyValidThree789"];

      markKeyDead("AIzaKeyDeadTwo456");

      const picked1 = getActiveGeminiKey();
      const picked2 = getActiveGeminiKey();
      const picked3 = getActiveGeminiKey();

      expect([picked1, picked2, picked3]).not.toContain("AIzaKeyDeadTwo456");
      expect(isKeyDead("AIzaKeyDeadTwo456")).toBe(true);

      CONFIG.GEMINI_API_KEYS = origKeys;
      resetDeadKeys();
    });
  });

  describe("Header format error handling & error message sanitization", () => {
    it("isApiKeyError should detect header format errors thrown by fetch/undici", () => {
      const headerErr1 = new TypeError("Header 'x-goog-api-key' has invalid value");
      expect(isApiKeyError(headerErr1)).toBe(true);

      const headerErr2 = new Error("Header 'x-goog-api-key' contains invalid characters");
      expect(isApiKeyError(headerErr2)).toBe(true);

      const headerErr3 = new Error("Invalid header value for key");
      expect(isApiKeyError(headerErr3)).toBe(true);

      const authErr401 = { status: 401, message: "Request had invalid authentication credentials" };
      expect(isApiKeyError(authErr401)).toBe(true);

      const authErr403 = { status: 403, message: "The caller does not have permission" };
      expect(isApiKeyError(authErr403)).toBe(true);

      const apiKeyInvalid = new Error("API_KEY_INVALID: API key not valid. Please pass a valid API key.");
      expect(isApiKeyError(apiKeyInvalid)).toBe(true);

      // Normal rate limit or server error should NOT be flagged as API key error
      const rateLimitErr = { status: 429, message: "Resource has been exhausted (e.g. check quota)." };
      expect(isApiKeyError(rateLimitErr)).toBe(false);

      const serverErr = { status: 503, message: "The service is temporarily unavailable." };
      expect(isApiKeyError(serverErr)).toBe(false);
    });

    it("sanitizeErrorMessage should mask raw API keys and flatten newlines", () => {
      const secret = "AIzaSyD5TestSecretKey9876";
      const dirtyMsg = `Error: Header 'x-goog-api-key' has invalid value: ${secret}\r\nDetails on line 2\n`;

      const cleaned = sanitizeErrorMessage(dirtyMsg, secret);
      expect(cleaned).not.toContain(secret);
      expect(cleaned).toContain("AIza...9876");
      expect(cleaned).not.toContain("\r");
      expect(cleaned).not.toContain("\n");
    });

    it("sanitizeErrorMessage should mask patterns matching AIza API keys", () => {
      const rawText = "Failed with key AIzaSyABC1234567890XYZ and code 400";
      const cleaned = sanitizeErrorMessage(rawText);
      expect(cleaned).not.toContain("AIzaSyABC1234567890XYZ");
      expect(cleaned).toContain("AIza...0XYZ");
    });
  });

  describe("Database API key persistence hygiene", () => {
    it("setSetting and getSetting should sanitize persistent gemini_api_key", () => {
      const dirtyKey = "  'AIzaSyDbKeyWithQuotes123'\r\n ";
      setSetting("gemini_api_key", dirtyKey);

      const readBack = getSetting("gemini_api_key");
      expect(readBack).toBe("AIzaSyDbKeyWithQuotes123");
      expect(readBack).not.toContain("'");
      expect(readBack).not.toContain("\r");
      expect(readBack).not.toContain("\n");
    });

    it("setSetting should reject malformed gemini_api_key and remove it", () => {
      setSetting("gemini_api_key", "invalid with spaces and \x00");
      const readBack = getSetting("gemini_api_key");
      expect(readBack).toBe("");
    });
  });

  describe("Gemini Model Fallback & Cooldown Resilience (Fakes / No Network)", () => {
    it("503 skips to next model without retry (and skips duplicate alias)", async () => {
      modelCooldowns.clear();
      setSetting("ai_model", "");
      setSetting("gemini_api_key", "AIzaSyFakeKeyForTest123");
      const callCounts: Record<string, number> = {};

      setAiClientFactory((_key: string) => ({
        models: {
          generateContent: async (params: any) => {
            const m = params.model;
            callCounts[m] = (callCounts[m] || 0) + 1;
            if (m === "gemini-3.8-flash") {
              const err: any = new Error("503 Service Unavailable");
              err.status = 503;
              throw err;
            }
            return {
              text: "Response from fallback model",
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ text: "Response from fallback model" }],
                  },
                },
              ],
              functionCalls: [],
            };
          },
        },
      }));

      try {
        const reply = await askGemini(99999999, "سلام تست", undefined, { isGuest: true, from: { id: 99999999 } });
        expect(reply).toBe("Response from fallback model");
        // Verify NO same-model retry for 503: gemini-3.8-flash called exactly once
        expect(callCounts["gemini-3.8-flash"]).toBe(1);
        // Duplicate alias gemini-3.7-flash is skipped within the same message!
        expect(callCounts["gemini-3.7-flash"]).toBeUndefined();
        // Fallback switches to next distinct tier candidate: gemini-3.6-flash
        expect(callCounts["gemini-3.6-flash"]).toBe(1);
        // Verify failing model and its alias share cooldown
        expect(isModelInCooldown("gemini-3.8-flash")).toBe(true);
        expect(isModelInCooldown("gemini-3.7-flash")).toBe(true);
      } finally {
        resetAiClientFactory();
        modelCooldowns.clear();
        deleteSetting("gemini_api_key");
      }
    });

    it("timeout switches candidate within the new limit (and skips duplicate alias)", async () => {
      modelCooldowns.clear();
      setSetting("ai_model", "");
      setSetting("gemini_api_key", "AIzaSyFakeKeyForTest123");
      setGeminiModelTimeoutMs(150); // Test with fast timeout
      const callCounts: Record<string, number> = {};

      setAiClientFactory((_key: string) => ({
        models: {
          generateContent: async (params: any) => {
            const m = params.model;
            callCounts[m] = (callCounts[m] || 0) + 1;
            if (m === "gemini-3.8-flash") {
              // Simulate hung request that times out
              return new Promise(() => {});
            }
            return {
              text: "Recovered after timeout",
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ text: "Recovered after timeout" }],
                  },
                },
              ],
              functionCalls: [],
            };
          },
        },
      }));

      const startTime = Date.now();
      try {
        const reply = await askGemini(99999999, "تست تایم‌اوت", undefined, { isGuest: true, from: { id: 99999999 } });
        const elapsed = Date.now() - startTime;
        expect(reply).toBe("Recovered after timeout");
        expect(callCounts["gemini-3.8-flash"]).toBe(1);
        expect(callCounts["gemini-3.7-flash"]).toBeUndefined();
        expect(callCounts["gemini-3.6-flash"]).toBe(1);
        expect(elapsed).toBeGreaterThanOrEqual(140);
        expect(elapsed).toBeLessThan(3000); // Switched candidate within limit, well below 30s
        expect(isModelInCooldown("gemini-3.8-flash")).toBe(true);
        expect(isModelInCooldown("gemini-3.7-flash")).toBe(true);
      } finally {
        resetAiClientFactory();
        resetGeminiModelTimeoutMs();
        modelCooldowns.clear();
        deleteSetting("gemini_api_key");
      }
    });

    it("underlying request is cancelled with AbortSignal on timeout", async () => {
      modelCooldowns.clear();
      setSetting("ai_model", "");
      setSetting("gemini_api_key", "AIzaSyFakeKeyForTest123");
      setGeminiModelTimeoutMs(80); // Fast timeout for testing

      let passedSignal: AbortSignal | undefined;
      let abortedWhenObserved = false;

      setAiClientFactory((_key: string) => ({
        models: {
          generateContent: async (params: any) => {
            const m = params.model;
            if (m === "gemini-3.8-flash") {
              passedSignal = params?.config?.abortSignal;
              return new Promise((resolve, reject) => {
                if (passedSignal) {
                  passedSignal.addEventListener("abort", () => {
                    abortedWhenObserved = true;
                    const err: any = new Error("Request aborted");
                    err.name = "AbortError";
                    reject(err);
                  });
                }
              });
            }
            return {
              text: "Success from fallback model",
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ text: "Success from fallback model" }],
                  },
                },
              ],
              functionCalls: [],
            };
          },
        },
      }));

      try {
        const reply = await askGemini(99999999, "تست کنسل شدن سیگنال", undefined, { isGuest: true, from: { id: 99999999 } });
        expect(reply).toBe("Success from fallback model");
        expect(passedSignal).toBeDefined();
        expect(passedSignal!.aborted).toBe(true);
        expect(abortedWhenObserved).toBe(true);
      } finally {
        resetAiClientFactory();
        resetGeminiModelTimeoutMs();
        modelCooldowns.clear();
        deleteSetting("gemini_api_key");
      }
    });

    it("total budget across candidates returns Persian try again line when exceeded", async () => {
      modelCooldowns.clear();
      setSetting("ai_model", "");
      setSetting("gemini_api_key", "AIzaSyFakeKeyForTest123");
      setGeminiModelTimeoutMs(70);
      setGeminiMessageBudgetMs(150); // Tight 150ms message budget

      setAiClientFactory((_key: string) => ({
        models: {
          generateContent: async () => {
            // Every candidate hangs until timed out
            return new Promise(() => {});
          },
        },
      }));

      const startTime = Date.now();
      try {
        const reply = await askGemini(99999999, "تست بودجه کل پیام", undefined, { isGuest: true, from: { id: 99999999 } });
        const elapsed = Date.now() - startTime;
        expect(reply).toBe(BUDGET_EXCEEDED_MESSAGE);
        expect(reply).toBe("زمان پاسخ‌گویی طولانی شد، لطفاً دوباره تلاش کنید ⏳");
        expect(elapsed).toBeGreaterThanOrEqual(130);
        expect(elapsed).toBeLessThan(1500); // Exited early via total budget
      } finally {
        resetAiClientFactory();
        resetGeminiModelTimeoutMs();
        resetGeminiMessageBudgetMs();
        modelCooldowns.clear();
        deleteSetting("gemini_api_key");
      }
    });

    it("cooldown starts at 5m, never exceeds 300 s, and does not escalate for 503/timeout", () => {
      const model = "gemini-exp-cooldown-test";
      resetModelCooldown(model);

      // Failure 1: 5 minutes (300,000ms = 300s)
      markModelCooldown(model, 503);
      let entry = modelCooldowns.get(model)!;
      expect(entry).toBeDefined();
      expect(entry.durationMs).toBe(INITIAL_COOLDOWN_MS); // 300,000 ms
      expect(isModelInCooldown(model)).toBe(true);

      // Failure 2: does NOT escalate, stays 300s
      markModelCooldown(model, 503);
      entry = modelCooldowns.get(model)!;
      expect(entry.durationMs).toBe(INITIAL_COOLDOWN_MS);

      // Failure 3: stays 300s
      markModelCooldown(model, 503);
      entry = modelCooldowns.get(model)!;
      expect(entry.durationMs).toBe(INITIAL_COOLDOWN_MS);

      // Failure 4: stays 300s
      markModelCooldown(model, 503);
      entry = modelCooldowns.get(model)!;
      expect(entry.durationMs).toBe(INITIAL_COOLDOWN_MS);

      // Timeouts: also capped at 300s without escalation
      markModelCooldown(model);
      entry = modelCooldowns.get(model)!;
      expect(entry.durationMs).toBe(INITIAL_COOLDOWN_MS);

      // Success: resets cooldown
      resetModelCooldown(model);
      expect(modelCooldowns.has(model)).toBe(false);
      expect(isModelInCooldown(model)).toBe(false);

      // Subsequent failure starts fresh at 5 minutes
      markModelCooldown(model, 503);
      entry = modelCooldowns.get(model)!;
      expect(entry.durationMs).toBe(INITIAL_COOLDOWN_MS);
      resetModelCooldown(model);
    });

    it("models in active cooldown are excluded from candidates (and alias shares cooldown)", () => {
      setSetting("ai_model", "");
      modelCooldowns.clear();

      const initialChain = getModelCandidateChain();
      expect(initialChain[0]).toBe("gemini-3.8-flash");

      // Enter cooldown on primary model
      markModelCooldown("gemini-3.8-flash", 503);
      const chainAfterCooldown = getModelCandidateChain();
      expect(chainAfterCooldown).not.toContain("gemini-3.8-flash");
      expect(chainAfterCooldown).not.toContain("gemini-3.7-flash");
      expect(chainAfterCooldown[0]).toBe("gemini-3.6-flash");

      // When cooldown is cleared, candidate is restored
      resetModelCooldown("gemini-3.8-flash");
      const chainAfterReset = getModelCandidateChain();
      expect(chainAfterReset[0]).toBe("gemini-3.8-flash");
    });

    it("should retain strict 300s (5-minute) cooldown for HTTP 429 quota exhaustion", () => {
      const model = "gemini-test-429-quota";
      markModelCooldown(model, 429);
      const entry = modelCooldowns.get(model);
      expect(entry).toBeDefined();
      expect(entry!.durationMs).toBe(300000);
      expect(isModelInCooldown(model)).toBe(true);
      modelCooldowns.delete(model);
    });
  });

  describe("Primary Candidate Recovery & Tier Ordering", () => {
    it("should prioritize gemini-3.8-flash as primary model by default", () => {
      // Ensure clean state without stored override
      setSetting("ai_model", "");
      modelCooldowns.clear();

      const chain = getModelCandidateChain();
      expect(chain.length).toBeGreaterThan(0);
      expect(chain[0]).toBe("gemini-3.8-flash");
    });

    it("should temporarily fallback when primary model is in cooldown, then recover immediately when cooldown expires", () => {
      setSetting("ai_model", "");
      modelCooldowns.clear();

      const primary = "gemini-3.8-flash";
      const initialChain = getModelCandidateChain();
      expect(initialChain[0]).toBe(primary);

      // Simulate transient 503 spike (25s cooldown)
      markModelCooldown(primary, 25000);
      const degradedChain = getModelCandidateChain();
      expect(degradedChain).not.toContain(primary);
      expect(degradedChain).not.toContain("gemini-3.7-flash");
      expect(degradedChain[0]).toBe("gemini-3.6-flash");

      // Cooldown expires (simulate expiration)
      resetModelCooldown(primary);
      const recoveredChain = getModelCandidateChain();
      expect(recoveredChain[0]).toBe(primary);
    });

    it("should respect stored /model override as primary candidate", () => {
      modelCooldowns.clear();
      setSetting("ai_model", "gemini-3.7-flash");

      const chain = getModelCandidateChain();
      expect(chain[0]).toBe("gemini-3.7-flash");

      // Cleanup
      setSetting("ai_model", "");
    });
  });

  describe("Multimodal History Pruning (pruneMultimodalHistory)", () => {
    it("should strip inlineData parts from historical turns while preserving it strictly on immediate current turn", () => {
      const rawPayload = [
        {
          role: "user",
          parts: [
            { text: "این تصویر اول چیه؟" },
            { inlineData: { mimeType: "image/jpeg", data: "historical_base64_aaa..." } },
          ],
        },
        {
          role: "model",
          parts: [{ text: "یک عکس از گربه است." }],
        },
        {
          role: "user",
          parts: [
            { text: "این تصویر جدید چیه؟" },
            { inlineData: { mimeType: "image/jpeg", data: "current_turn_base64_bbb..." } },
          ],
        },
      ];

      const pruned = pruneMultimodalHistory(rawPayload);
      expect(pruned.length).toBe(3);

      // Historical turn 0: inlineData must be stripped
      const turn0Parts = pruned[0].parts;
      expect(turn0Parts.some((p: any) => p.inlineData)).toBe(false);
      expect(turn0Parts.length).toBe(1);
      expect(turn0Parts[0].text).toBe("این تصویر اول چیه؟");

      // Historical turn 1: model text intact
      expect(pruned[1].parts[0].text).toBe("یک عکس از گربه است.");

      // Immediate current turn 2: inlineData must be strictly preserved
      const turn2Parts = pruned[2].parts;
      expect(turn2Parts.some((p: any) => p.inlineData)).toBe(true);
      expect(turn2Parts[1].inlineData.data).toBe("current_turn_base64_bbb...");
    });

    it("should strip data URIs from text in historical turns", () => {
      const payload = [
        {
          role: "user",
          parts: [{ text: "عکس: data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA... توضیحات" }],
        },
        {
          role: "user",
          parts: [{ text: "سوال نهایی" }],
        },
      ];

      const pruned = pruneMultimodalHistory(payload);
      expect(pruned[0].parts[0].text).toContain("[تصویر]");
      expect(pruned[0].parts[0].text).not.toContain("iVBORw0KGgoAAA");
      expect(pruned[1].parts[0].text).toBe("سوال نهایی");
    });

    it("should provide fallback text placeholder if a historical turn only contained image", () => {
      const payload = [
        {
          role: "user",
          parts: [{ inlineData: { mimeType: "image/jpeg", data: "only_image_data" } }],
        },
        {
          role: "user",
          parts: [{ text: "پیام جاری" }],
        },
      ];

      const pruned = pruneMultimodalHistory(payload);
      expect(pruned[0].parts.length).toBe(1);
      expect(pruned[0].parts[0].text).toBe("[تصویر]");
      expect(pruned[0].parts[0].inlineData).toBeUndefined();
    });

    it("should safely handle empty or single-turn payloads without errors", () => {
      expect(pruneMultimodalHistory([])).toEqual([]);

      const singleTurn = [
        {
          role: "user",
          parts: [
            { text: "تنها یک پیام" },
            { inlineData: { mimeType: "image/jpeg", data: "immediate_base64" } },
          ],
        },
      ];
      const res = pruneMultimodalHistory(singleTurn);
      expect(res.length).toBe(1);
      expect(res[0].parts.some((p: any) => p.inlineData)).toBe(true);
    });
  });

  describe("fix(gemini): lite call-2 400 fallback and sane cooldowns", () => {
    it("Call 1: 400 with thinkingConfig is retried once without it, succeeds, and is remembered per model", async () => {
      resetUnsupportedThinkingModels();
      setSetting("ai_model", "gemini-3.5-flash-lite");
      setSetting("ai_power_level", "medium");
      setSetting("gemini_api_key", "AIzaSyFakeKeyForTest123");
      resetModelCooldown("gemini-3.5-flash-lite");

      const attempts: any[] = [];
      setAiClientFactory((_key: string) => ({
        models: {
          generateContent: async (params: any) => {
            attempts.push(params);
            if (params.config?.thinkingConfig) {
              const err: any = new Error("INVALID_ARGUMENT: thinking_config not supported for model");
              err.status = 400;
              throw err;
            }
            return {
              text: "Success from call 1 retry",
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ text: "Success from call 1 retry" }],
                  },
                },
              ],
              functionCalls: [],
            };
          },
        },
      }));

      try {
        const reply1 = await askGemini(99999999, "تست کال ۱ فالبک", undefined, { isGuest: true, from: { id: 99999999 } });
        expect(reply1).toBe("Success from call 1 retry");
        // Verify attempt 1 had thinkingConfig and attempt 2 did NOT
        expect(attempts.length).toBe(2);
        expect(attempts[0].config?.thinkingConfig).toBeDefined();
        expect(attempts[1].config?.thinkingConfig).toBeUndefined();

        // Verify model is remembered in unsupportedThinkingModels
        expect(unsupportedThinkingModels.has("gemini-3.5-flash-lite")).toBe(true);

        // Subsequent request to the same model must be built WITHOUT thinkingConfig on the first try!
        attempts.length = 0;
        const reply2 = await askGemini(99999999, "تست کال ۱ مجدد", undefined, { isGuest: true, from: { id: 99999999 } });
        expect(reply2).toBe("Success from call 1 retry");
        expect(attempts.length).toBe(1);
        expect(attempts[0].config?.thinkingConfig).toBeUndefined();
      } finally {
        resetAiClientFactory();
        resetUnsupportedThinkingModels();
        resetModelCooldown("gemini-3.5-flash-lite");
        setSetting("ai_model", "");
        deleteSetting("ai_power_level");
        deleteSetting("gemini_api_key");
      }
    });

    it("Call 2: 400 for gemini-3.5-flash-lite retries once without thinkingConfig, succeeds, and is remembered", async () => {
      resetUnsupportedThinkingModels();
      setSetting("ai_model", "gemini-3.5-flash-lite");
      setSetting("ai_power_level", "high");
      setSetting("gemini_api_key", "AIzaSyFakeKeyForTest123");
      resetModelCooldown("gemini-3.5-flash-lite");

      let call1Count = 0;
      let call2Attempts: any[] = [];

      setAiClientFactory((_key: string) => ({
        models: {
          generateContent: async (params: any) => {
            const hasToolConfig = params.config?.toolConfig?.functionCallingConfig?.mode === "NONE";
            if (!hasToolConfig) {
              // Call 1: returns a tool call to trigger Call 2
              call1Count++;
              return {
                text: "",
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [
                        {
                          functionCall: {
                            name: "get_current_time",
                            args: {},
                          },
                        },
                      ],
                    },
                  },
                ],
                functionCalls: [
                  {
                    name: "get_current_time",
                    args: {},
                  },
                ],
              };
            } else {
              // Call 2
              call2Attempts.push(params);
              if (params.config?.thinkingConfig) {
                // Return 400 WITHOUT the word "thinking" in error text (simulating gemini-3.5-flash-lite)
                const err: any = new Error("400 Bad Request: INVALID_ARGUMENT");
                err.status = 400;
                throw err;
              }
              return {
                text: "Success after tool execution on call 2",
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [{ text: "Success after tool execution on call 2" }],
                    },
                  },
                ],
                functionCalls: [],
              };
            }
          },
        },
      }));

      try {
        const reply = await askGemini(99999999, "ساعت چنده؟", undefined, { isGuest: true, from: { id: 99999999 } });
        expect(reply).toBe("Success after tool execution on call 2");
        expect(call1Count).toBe(1);
        expect(call2Attempts.length).toBe(2);
        // First Call 2 attempt had thinkingConfig and mode NONE
        expect(call2Attempts[0].config?.thinkingConfig).toBeDefined();
        expect(call2Attempts[0].config?.toolConfig?.functionCallingConfig?.mode).toBe("NONE");
        // Second Call 2 attempt (fallback retry) had NO thinkingConfig and mode NONE
        expect(call2Attempts[1].config?.thinkingConfig).toBeUndefined();
        expect(call2Attempts[1].config?.toolConfig?.functionCallingConfig?.mode).toBe("NONE");

        // Verify model is remembered in unsupportedThinkingModels
        expect(unsupportedThinkingModels.has("gemini-3.5-flash-lite")).toBe(true);

        // Next turn: Call 2 must NOT have thinkingConfig from the start
        call2Attempts = [];
        const replyNext = await askGemini(99999999, "ساعت چنده الان؟", undefined, { isGuest: true, from: { id: 99999999 } });
        expect(replyNext).toBe("Success after tool execution on call 2");
        expect(call2Attempts.length).toBe(1);
        expect(call2Attempts[0].config?.thinkingConfig).toBeUndefined();
      } finally {
        resetAiClientFactory();
        resetUnsupportedThinkingModels();
        resetModelCooldown("gemini-3.5-flash-lite");
        setSetting("ai_model", "");
        deleteSetting("ai_power_level");
        deleteSetting("gemini_api_key");
      }
    });

    it("Cooldown caps and non-escalation: timeout and 503 cooldown never exceeds 300s and does not escalate", () => {
      const model = "gemini-test-cap-model";
      resetModelCooldown(model);

      for (let i = 1; i <= 5; i++) {
        markModelCooldown(model, 503);
        const cd = modelCooldowns.get(model)!;
        expect(cd.durationMs).toBe(300000); // exactly 300s
        expect(cd.durationMs).toBeLessThanOrEqual(300000);
      }

      // Timeout also never exceeds 300s and does not escalate
      resetModelCooldown(model);
      for (let i = 1; i <= 5; i++) {
        markModelCooldown(model, 504);
        const cd = modelCooldowns.get(model)!;
        expect(cd.durationMs).toBe(300000);
        expect(cd.durationMs).toBeLessThanOrEqual(300000);
      }

      // Default timeout (undefined status)
      resetModelCooldown(model);
      markModelCooldown(model);
      expect(modelCooldowns.get(model)!.durationMs).toBe(300000);

      resetModelCooldown(model);
    });

    it("No cooldown when ALL candidates fail with timeout or 503 within the same message", async () => {
      modelCooldowns.clear();
      setSetting("ai_model", "");
      setSetting("gemini_api_key", "AIzaSyFakeKeyForTest123");

      setAiClientFactory((_key: string) => ({
        models: {
          generateContent: async (_params: any) => {
            const err: any = new Error("503 Service Unavailable");
            err.status = 503;
            throw err;
          },
        },
      }));

      try {
        const reply = await askGemini(99999999, "تست قطعی کامل سرورها", undefined, { isGuest: true, from: { id: 99999999 } });
        expect(reply).toContain("سرور هوش مصنوعی در حال حاضر شلوغ است");

        // Because EVERY candidate failed with 503, no cooldown must be applied to any model!
        expect(isModelInCooldown("gemini-3.8-flash")).toBe(false);
        expect(isModelInCooldown("gemini-3.7-flash")).toBe(false);
        expect(isModelInCooldown("gemini-3.6-flash")).toBe(false);
        expect(isModelInCooldown("gemini-3.5-flash")).toBe(false);
      } finally {
        resetAiClientFactory();
        modelCooldowns.clear();
        deleteSetting("gemini_api_key");
      }
    });

    it("Alias models share one cooldown and skip duplicate alias within a message", async () => {
      modelCooldowns.clear();
      setSetting("ai_model", "");
      setSetting("gemini_api_key", "AIzaSyFakeKeyForTest123");

      // 1. Direct shared cooldown verification
      markModelCooldown("gemini-3.8-flash", 503);
      expect(isModelInCooldown("gemini-3.8-flash")).toBe(true);
      expect(isModelInCooldown("gemini-3.7-flash")).toBe(true); // shared!

      resetModelCooldown("gemini-3.7-flash");
      expect(isModelInCooldown("gemini-3.8-flash")).toBe(false);
      expect(isModelInCooldown("gemini-3.7-flash")).toBe(false);

      markModelCooldown("gemini-3.5-flash", 503);
      expect(isModelInCooldown("gemini-3.6-flash")).toBe(true); // shared!
      expect(isModelInCooldown("gemini-3.5-flash")).toBe(true);
      resetModelCooldown("gemini-3.6-flash");

      // 2. Duplicate alias is skipped within a message
      const calledModels: string[] = [];
      setAiClientFactory((_key: string) => ({
        models: {
          generateContent: async (params: any) => {
            calledModels.push(params.model);
            if (params.model === "gemini-3.8-flash") {
              const err: any = new Error("429 Resource has been exhausted");
              err.status = 429;
              throw err;
            }
            return {
              text: "Success from 3.6 fallback",
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ text: "Success from 3.6 fallback" }],
                  },
                },
              ],
              functionCalls: [],
            };
          },
        },
      }));

      try {
        const reply = await askGemini(99999999, "تست اسکیپ الیاس", undefined, { isGuest: true, from: { id: 99999999 } });
        expect(reply).toBe("Success from 3.6 fallback");
        expect(calledModels).toContain("gemini-3.8-flash");
        // gemini-3.7-flash MUST be skipped within this message as duplicate alias of 3.8
        expect(calledModels).not.toContain("gemini-3.7-flash");
        expect(calledModels).toContain("gemini-3.6-flash");
      } finally {
        resetAiClientFactory();
        modelCooldowns.clear();
        deleteSetting("gemini_api_key");
      }
    });
  });
});
