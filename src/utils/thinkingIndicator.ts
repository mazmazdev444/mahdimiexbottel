import { Context } from "grammy";
import { logHtmlFallback, sendSafeMessage } from "./chunker";
import { stripHtmlForPlainFallback } from "./formatter";

export type ThinkingChatAction =
  | "typing"
  | "upload_photo"
  | "upload_video"
  | "upload_document"
  | "find_location";

export interface ThinkingIndicatorOptions {
  ctx: Context;
  statusText?: string;
  replyParameters?: { message_id: number; allow_sending_without_reply?: boolean };
  typingIntervalMs?: number;
  draftIntervalMs?: number;
  statusIntervalMs?: number;
  streamThrottleMs?: number;
  chatAction?: ThinkingChatAction;
  signal?: AbortSignal;
  preferDraft?: boolean;
}

export interface DeliverFinalOptions {
  reply_markup?: any;
  reply_parameters?: { message_id: number; allow_sending_without_reply?: boolean };
}

function parseRetryAfterMs(err: any): number | null {
  const paramRetry = err?.parameters?.retry_after;
  if (typeof paramRetry === "number" && paramRetry > 0) {
    return paramRetry * 1000;
  }
  const msg = String(err?.description || err?.message || "");
  const match = msg.match(/retry\s+after\s+(\d+)/i);
  if (match && match[1]) {
    const secs = parseInt(match[1], 10);
    if (!Number.isNaN(secs) && secs > 0) {
      return secs * 1000;
    }
  }
  return null;
}

function isNotModifiedError(err: any): boolean {
  const msg = String(err?.description || err?.message || "").toLowerCase();
  return msg.includes("message is not modified");
}

/**
 * Reusable lifecycle manager for live `Thinking... Xs` feedback, persistent `typing`
 * chat action, private-chat `sendMessageDraft` streaming with automatic status-message
 * fallback, and leak-free cleanup via `stop()` / `withThinkingIndicator()`.
 */
export class ThinkingIndicator {
  private readonly ctx: Context;
  private readonly statusText: string;
  private readonly replyParameters?: { message_id: number; allow_sending_without_reply?: boolean };
  private readonly typingIntervalMs: number;
  private readonly statusUpdateIntervalMs: number;
  private readonly streamThrottleMs: number;
  private readonly chatAction: ThinkingChatAction;
  private readonly signal?: AbortSignal;
  private readonly preferDraft: boolean;
  private readonly isPrivate: boolean;
  private readonly draftId: number;
  private readonly messageThreadId?: number;

  private startMs = 0;
  private started = false;
  private stopped = false;
  private isStreaming = false;
  private draftFailed = false;
  private fallbackInitializing: Promise<void> | null = null;
  private statusMsg: { message_id: number } | null = null;

  private typingTimer: ReturnType<typeof setInterval> | null = null;
  private statusTimer: ReturnType<typeof setInterval> | null = null;
  private streamTimer: ReturnType<typeof setTimeout> | null = null;

  private latestStreamText = "";
  private lastEditedStreamText = "";
  private lastStreamEditTime = 0;
  private isStreamEditing = false;
  private lastSentStatusText = "";
  private retryAfterUntil = 0;
  private typingRetryAfterUntil = 0;
  private abortListener: (() => void) | null = null;
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(options: ThinkingIndicatorOptions) {
    this.ctx = options.ctx;
    this.statusText = options.statusText || "💭 <i>در حال تفکر و تدوین پاسخ هوشمند... ⏳</i>";
    this.replyParameters = options.replyParameters;
    this.isPrivate = this.ctx.chat?.type === "private";
    this.typingIntervalMs = options.typingIntervalMs ?? 4000;
    this.statusUpdateIntervalMs =
      options.statusIntervalMs ??
      (this.isPrivate ? (options.draftIntervalMs ?? 1500) : 5000);
    this.streamThrottleMs = options.streamThrottleMs ?? 1500;
    this.chatAction = options.chatAction ?? "typing";
    this.signal = options.signal;
    this.preferDraft = options.preferDraft ?? true;

    const rawId =
      this.ctx.update?.update_id ||
      this.ctx.message?.message_id ||
      Date.now();
    this.draftId = Math.max(1, Math.abs(Math.trunc(rawId)) || 1);
    this.messageThreadId = (this.ctx.message as any)?.message_thread_id;
  }

  /**
   * Returns monotonic elapsed seconds since `start()`.
   */
  getElapsedSeconds(): number {
    if (!this.startMs) return 0;
    return Math.max(0, Math.floor((performance.now() - this.startMs) / 1000));
  }

  /**
   * Returns true if Telegram `sendMessageDraft` is supported and active for this private chat.
   */
  isDraftModeActive(): boolean {
    return (
      this.isPrivate &&
      this.preferDraft &&
      !this.draftFailed &&
      !this.statusMsg &&
      typeof this.ctx.chat?.id === "number" &&
      typeof (this.ctx.api as any)?.sendMessageDraft === "function"
    );
  }

  getStatusMessageId(): number | undefined {
    return this.statusMsg?.message_id;
  }

  private trackPromise<T>(p: Promise<T>): Promise<T> {
    this.inFlight.add(p);
    p.finally(() => {
      this.inFlight.delete(p);
    }).catch(() => {});
    return p;
  }

  private formatThinkingStatus(elapsedSeconds: number): string {
    if (elapsedSeconds <= 0) return this.statusText;
    return `${this.statusText} ${elapsedSeconds}s`;
  }

  private async sendTypingAction(): Promise<void> {
    if (this.stopped || this.signal?.aborted) return;
    if (Date.now() < this.typingRetryAfterUntil) return;
    if (typeof this.ctx.replyWithChatAction !== "function") return;
    try {
      await this.ctx.replyWithChatAction(this.chatAction);
    } catch (err: any) {
      const retryMs = parseRetryAfterMs(err);
      if (retryMs) {
        this.typingRetryAfterUntil = Date.now() + retryMs;
      }
    }
  }

  private async trySendDraft(text: string, parseMode?: "HTML"): Promise<boolean> {
    if (!this.isDraftModeActive() || this.stopped || this.signal?.aborted) return false;
    if (Date.now() < this.retryAfterUntil) return true;
    const chatId = this.ctx.chat!.id;
    const other: Record<string, any> = {};
    if (parseMode) other.parse_mode = parseMode;
    if (this.messageThreadId !== undefined) other.message_thread_id = this.messageThreadId;

    try {
      await (this.ctx.api as any).sendMessageDraft(chatId, this.draftId, text, other);
      return true;
    } catch (err: any) {
      const retryMs = parseRetryAfterMs(err);
      if (retryMs) {
        this.retryAfterUntil = Date.now() + retryMs;
        return true;
      }
      if (isNotModifiedError(err)) {
        return true;
      }
      // Fall back to temporary status message + editMessageText on draft error
      this.draftFailed = true;
      return false;
    }
  }

  private async ensureFallbackStatusMessage(initialText?: string): Promise<void> {
    if (this.statusMsg || this.stopped || this.signal?.aborted) return;
    if (this.fallbackInitializing) {
      await this.fallbackInitializing;
      return;
    }

    this.fallbackInitializing = (async () => {
      try {
        const opts: Record<string, any> = { parse_mode: "HTML" };
        if (this.replyParameters) {
          opts.reply_parameters = this.replyParameters;
        }
        const msg = await this.ctx.reply(initialText || this.statusText, opts);
        if (msg && typeof msg.message_id === "number") {
          this.statusMsg = msg;
          this.lastSentStatusText = initialText || this.statusText;
        }
      } catch {
        // Ignore fallback creation failure so LLM call still proceeds
      } finally {
        this.fallbackInitializing = null;
      }
    })();

    await this.fallbackInitializing;
  }

  private async editStatusMessage(text: string, parseMode?: "HTML"): Promise<void> {
    if (this.stopped || !this.ctx.chat || !this.ctx.api?.editMessageText) return;
    if (!this.statusMsg) {
      await this.ensureFallbackStatusMessage(text);
      return;
    }
    if (text === this.lastSentStatusText) return;
    if (Date.now() < this.retryAfterUntil) return;

    try {
      const opts = parseMode ? { parse_mode: parseMode } : undefined;
      await this.ctx.api.editMessageText(
        this.ctx.chat.id,
        this.statusMsg.message_id,
        text,
        opts
      );
      this.lastSentStatusText = text;
    } catch (err: any) {
      const retryMs = parseRetryAfterMs(err);
      if (retryMs) {
        this.retryAfterUntil = Date.now() + retryMs;
      }
      // Silently ignore "message is not modified" and transient errors
    }
  }

  /**
   * Starts persistent typing action and live `Thinking... Xs` updates.
   */
  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    this.startMs = performance.now();

    if (this.signal) {
      this.abortListener = () => {
        this.clearTimers();
      };
      if (this.signal.aborted) {
        this.stopped = true;
        return;
      }
      this.signal.addEventListener("abort", this.abortListener, { once: true });
    }

    // Immediate typing indicator + periodic refresh (~4s)
    await this.trackPromise(this.sendTypingAction());
    this.typingTimer = setInterval(() => {
      if (this.stopped || this.signal?.aborted) {
        if (this.typingTimer) {
          clearInterval(this.typingTimer);
          this.typingTimer = null;
        }
        return;
      }
      this.trackPromise(this.sendTypingAction());
    }, this.typingIntervalMs);

    // Initial thinking indicator (draft in private if supported, else temporary status message)
    if (this.isDraftModeActive()) {
      const ok = await this.trackPromise(this.trySendDraft(this.statusText, "HTML"));
      if (!ok && !this.stopped && !this.signal?.aborted) {
        await this.trackPromise(this.ensureFallbackStatusMessage(this.statusText));
      }
    } else {
      await this.trackPromise(this.ensureFallbackStatusMessage(this.statusText));
    }

    if (this.stopped || this.signal?.aborted) {
      this.clearTimers();
      return;
    }

    // Live elapsed timer updates (using monotonic clock)
    this.statusTimer = setInterval(() => {
      if (this.stopped || this.isStreaming || this.signal?.aborted) {
        if (this.statusTimer) {
          clearInterval(this.statusTimer);
          this.statusTimer = null;
        }
        return;
      }

      const elapsed = this.getElapsedSeconds();
      const text = this.formatThinkingStatus(elapsed);

      if (this.isDraftModeActive()) {
        this.trackPromise(
          this.trySendDraft(text, "HTML").then(async (ok) => {
            if (!ok && !this.stopped && !this.isStreaming && !this.signal?.aborted) {
              await this.editStatusMessage(text, "HTML");
            }
          })
        );
      } else {
        this.trackPromise(this.editStatusMessage(text, "HTML"));
      }
    }, this.statusUpdateIntervalMs);
  }

  /**
   * Streams partial LLM output into either `sendMessageDraft` or the fallback status message.
   * Stops the `Thinking... Xs` timer immediately once streaming begins.
   */
  updateStream(accumulatedText: string): void {
    if (this.stopped || this.signal?.aborted) return;
    if (!this.isStreaming) {
      this.isStreaming = true;
      if (this.statusTimer) {
        clearInterval(this.statusTimer);
        this.statusTimer = null;
      }
    }
    this.latestStreamText = accumulatedText;
    this.scheduleStreamFlush();
  }

  private scheduleStreamFlush(): void {
    if (this.stopped || this.signal?.aborted || !this.ctx.chat) return;
    if (!this.isDraftModeActive() && !this.statusMsg) return;

    const now = Date.now();
    const elapsedSinceLast = now - this.lastStreamEditTime;

    if (elapsedSinceLast >= this.streamThrottleMs && !this.isStreamEditing) {
      this.trackPromise(this.performStreamFlush());
    } else if (!this.streamTimer) {
      const delay = Math.max(0, this.streamThrottleMs - elapsedSinceLast);
      this.streamTimer = setTimeout(() => {
        this.streamTimer = null;
        this.trackPromise(this.performStreamFlush());
      }, delay);
    }
  }

  private async performStreamFlush(): Promise<void> {
    if (this.stopped || this.signal?.aborted || !this.ctx.chat || this.isStreamEditing) return;

    const textToEdit = this.latestStreamText;
    if (!textToEdit || textToEdit === this.lastEditedStreamText) return;

    const truncated = textToEdit.length > 3500 ? textToEdit.slice(0, 3500) : textToEdit;
    const content = `${truncated}▌`;

    this.isStreamEditing = true;
    this.lastStreamEditTime = Date.now();
    this.lastEditedStreamText = textToEdit;

    try {
      if (this.isDraftModeActive()) {
        const ok = await this.trySendDraft(content);
        if (!ok && !this.stopped && !this.signal?.aborted) {
          await this.ensureFallbackStatusMessage(content);
          if (this.statusMsg && this.ctx.api?.editMessageText) {
            await this.ctx.api
              .editMessageText(this.ctx.chat.id, this.statusMsg.message_id, content)
              .catch(() => {});
          }
        }
      } else if (this.statusMsg && this.ctx.api?.editMessageText) {
        try {
          await this.ctx.api.editMessageText(this.ctx.chat.id, this.statusMsg.message_id, content);
        } catch (err: any) {
          const retryMs = parseRetryAfterMs(err);
          if (retryMs) {
            this.retryAfterUntil = Date.now() + retryMs;
          }
          // Ignore "message is not modified" and transient edit errors
        }
      }
    } finally {
      this.isStreamEditing = false;
      if (
        !this.stopped &&
        !this.signal?.aborted &&
        this.latestStreamText !== this.lastEditedStreamText &&
        !this.streamTimer
      ) {
        const remaining = this.streamThrottleMs - (Date.now() - this.lastStreamEditTime);
        this.streamTimer = setTimeout(() => {
          this.streamTimer = null;
          this.trackPromise(this.performStreamFlush());
        }, Math.max(0, remaining));
      }
    }
  }

  /**
   * Stops background timers and delivers the final formatted HTML response cleanly,
   * automatically falling back to plain text or multi-chunk splitting when required.
   */
  async deliverFinal(
    formattedHtml: string,
    plainTextFallback: string,
    options: DeliverFinalOptions = {}
  ): Promise<void> {
    await this.stop();

    const replyParams = options.reply_parameters ?? this.replyParameters;

    // Draft-only path (no persistent statusMsg created): send final formatted message normally
    if (!this.statusMsg) {
      await sendSafeMessage(this.ctx, formattedHtml, {
        parse_mode: "HTML",
        reply_markup: options.reply_markup,
        reply_parameters: replyParams,
        _preformattedHtml: true,
      });
      return;
    }

    // Status message exists (fallback / group / mock mode)
    if (formattedHtml.length <= 4000 && this.ctx.chat && this.ctx.api?.editMessageText) {
      try {
        await this.ctx.api.editMessageText(
          this.ctx.chat.id,
          this.statusMsg.message_id,
          formattedHtml,
          {
            parse_mode: "HTML",
            ...(options.reply_markup ? { reply_markup: options.reply_markup } : {}),
          }
        );
        return;
      } catch (err: any) {
        logHtmlFallback(err, formattedHtml.length, this.ctx.chat?.type);
        const cleanPlain = plainTextFallback || stripHtmlForPlainFallback(formattedHtml);
        try {
          await this.ctx.api.editMessageText(
            this.ctx.chat.id,
            this.statusMsg.message_id,
            cleanPlain,
            {
              parse_mode: null as any,
              _rawText: true,
              ...(options.reply_markup ? { reply_markup: options.reply_markup } : {}),
            } as any
          );
          return;
        } catch {
          // If edit failed completely, clean up status message and send via sendSafeMessage
        }
      }
    }

    await this.deleteStatusMessage();
    await sendSafeMessage(this.ctx, formattedHtml, {
      parse_mode: "HTML",
      reply_markup: options.reply_markup,
      reply_parameters: replyParams,
      _preformattedHtml: true,
    });
  }

  /**
   * Stops background timers and displays a short status/abort/error notice cleanly.
   */
  async deliverStatus(text: string): Promise<void> {
    await this.stop();

    if (this.statusMsg && this.ctx.chat && this.ctx.api?.editMessageText) {
      await this.ctx.api
        .editMessageText(this.ctx.chat.id, this.statusMsg.message_id, text)
        .catch(() => {});
      return;
    }

    const opts: Record<string, any> = {};
    if (this.replyParameters) opts.reply_parameters = this.replyParameters;
    await this.ctx.reply(text, opts).catch(() => {});
  }

  async deleteStatusMessage(): Promise<void> {
    if (this.statusMsg && this.ctx.chat && this.ctx.api?.deleteMessage) {
      const msgId = this.statusMsg.message_id;
      this.statusMsg = null;
      await this.ctx.api.deleteMessage(this.ctx.chat.id, msgId).catch(() => {});
    }
  }

  private clearTimers(): void {
    if (this.typingTimer) {
      clearInterval(this.typingTimer);
      this.typingTimer = null;
    }
    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
    if (this.streamTimer) {
      clearTimeout(this.streamTimer);
      this.streamTimer = null;
    }
  }

  /**
   * Cancels all background intervals/timeouts and awaits any in-flight API calls.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();

    if (this.signal && this.abortListener) {
      this.signal.removeEventListener("abort", this.abortListener);
      this.abortListener = null;
    }

    if (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }
}

/**
 * Runs an async operation wrapped with `ThinkingIndicator` lifecycle,
 * guaranteeing background indicator tasks are stopped and awaited in `finally`.
 */
export async function withThinkingIndicator<T>(
  options: ThinkingIndicatorOptions,
  fn: (indicator: ThinkingIndicator) => Promise<T>
): Promise<T> {
  const indicator = new ThinkingIndicator(options);
  await indicator.start();
  try {
    return await fn(indicator);
  } finally {
    await indicator.stop();
  }
}
