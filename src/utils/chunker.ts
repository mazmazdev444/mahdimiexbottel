import { Context } from "grammy";
import { markdownToTelegramHtml, stripHtmlForPlainFallback } from "./formatter";

const CHUNK_HTML_TAG_REGEX =
  /<(\/?)(b|strong|i|em|u|ins|s|strike|del|tg-spoiler|code|pre|blockquote|a|tg-emoji)(\s+[^>]*)?>/gi;

/**
 * Ensures split index never lands inside an HTML `<tag ...>` or `&entity;` token.
 */
function adjustSplitOutsideHtmlToken(text: string, splitIndex: number): number {
  if (splitIndex <= 0 || splitIndex >= text.length) return splitIndex;

  // Check if splitIndex is inside <...>
  const prefix = text.slice(0, splitIndex);
  const lastOpenBracket = prefix.lastIndexOf("<");
  const lastCloseBracket = prefix.lastIndexOf(">");
  if (lastOpenBracket > lastCloseBracket) {
    if (lastOpenBracket > 0) {
      return lastOpenBracket;
    }
    const nextClose = text.indexOf(">", splitIndex);
    if (nextClose !== -1 && nextClose + 1 < text.length) {
      return nextClose + 1;
    }
  }

  // Check if splitIndex is inside &...;
  const tailWindow = prefix.slice(Math.max(0, prefix.length - 12));
  const lastAmp = tailWindow.lastIndexOf("&");
  const lastSemi = tailWindow.lastIndexOf(";");
  if (lastAmp !== -1 && lastAmp > lastSemi) {
    const absAmp = Math.max(0, prefix.length - 12) + lastAmp;
    const afterText = text.slice(splitIndex, Math.min(text.length, splitIndex + 12));
    if (/^[a-zA-Z0-9#]+;/.test(afterText) && absAmp > 0) {
      return absAmp;
    }
  }

  return splitIndex;
}

/**
 * Computes unclosed Telegram HTML tags in `chunk` as an ordered LIFO stack.
 */
function getOpenHtmlTagStack(
  chunk: string
): Array<{ tag: string; openTag: string; closeTag: string }> {
  const stack: Array<{ tag: string; openTag: string; closeTag: string }> = [];
  CHUNK_HTML_TAG_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = CHUNK_HTML_TAG_REGEX.exec(chunk)) !== null) {
    const isClosing = match[1] === "/";
    const tag = match[2].toLowerCase();
    const attrs = match[3] || "";

    if (!isClosing) {
      stack.push({
        tag,
        openTag: attrs ? `<${tag}${attrs}>` : `<${tag}>`,
        closeTag: `</${tag}>`,
      });
    } else {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].tag === tag) {
          stack.splice(i, 1);
          break;
        }
      }
    }
  }
  return stack;
}

/**
 * Splits text into Telegram-safe chunks (max 3800 characters by default)
 * preserving code blocks, HTML tag nesting (LIFO), HTML entities, and line boundaries cleanly.
 */
export function splitMessage(text: string, maxLen = 3800): string[] {
  if (text.length <= maxLen && maxLen <= 4096) return [text];

  // Reserve safety headroom for closing tags when callers request near-4096 limits
  const effectiveMax = maxLen > 3950 ? 3900 : maxLen;
  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxLen && remaining.length <= 4096) {
      chunks.push(remaining);
      break;
    }

    let splitIndex = -1;

    // 1. Try splitting at double newline (paragraph boundary)
    const pBreak = remaining.lastIndexOf("\n\n", effectiveMax);
    if (pBreak > effectiveMax * 0.5) {
      splitIndex = pBreak;
    }

    // 2. Try splitting at single newline
    if (splitIndex === -1) {
      const lBreak = remaining.lastIndexOf("\n", effectiveMax);
      if (lBreak > effectiveMax * 0.4) {
        splitIndex = lBreak;
      }
    }

    // 3. Try splitting at space
    if (splitIndex === -1) {
      const sBreak = remaining.lastIndexOf(" ", effectiveMax);
      if (sBreak > effectiveMax * 0.3) {
        splitIndex = sBreak;
      }
    }

    // 4. Hard slice if no clean whitespace
    if (splitIndex === -1) {
      splitIndex = effectiveMax;
    }

    splitIndex = adjustSplitOutsideHtmlToken(remaining, splitIndex);
    if (splitIndex <= 0) {
      splitIndex = effectiveMax;
    }

    let chunk = remaining.slice(0, splitIndex).trim();
    remaining = remaining.slice(splitIndex).trim();

    // Preserve open raw markdown code blocks across chunks
    const codeBlocks = (chunk.match(/```/g) || []).length;
    if (codeBlocks % 2 !== 0) {
      chunk += "\n```";
      remaining = "```\n" + remaining;
    }

    // Preserve open Telegram HTML tags in strict LIFO order across chunk boundaries
    const openStack = getOpenHtmlTagStack(chunk);
    if (openStack.length > 0) {
      for (let i = openStack.length - 1; i >= 0; i--) {
        chunk += openStack[i].closeTag;
      }
      if (remaining.length > 0) {
        const reopenPrefix = openStack.map((t) => t.openTag).join("");
        remaining = reopenPrefix + remaining;
      }
    }

    chunks.push(chunk);
  }

  return chunks;
}

/**
 * Sends a Telegram chat action (e.g. "typing", "upload_video", "find_location") periodically until the async action completes.
 */
export async function withTyping<T>(
  ctx: Context,
  action: () => Promise<T>,
  chatAction: "typing" | "upload_video" | "find_location" = "typing"
): Promise<T> {
  const sendAction = async () => {
    if (typeof ctx.replyWithChatAction !== "function") return;
    try {
      await ctx.replyWithChatAction(chatAction);
    } catch {
      // Ignore chat action failures
    }
  };
  await sendAction();
  const interval = setInterval(sendAction, 4000);
  try {
    return await action();
  } finally {
    clearInterval(interval);
  }
}

/**
 * Diagnostic logger for HTML parse_mode rejections falling back to plain text (STEP 0b).
 * Logs ONE line with: Telegram error description (contains offset only), message length, and chat type.
 * Never logs message text.
 */
export function logHtmlFallback(err: any, messageLength: number, chatType?: string): void {
  const errDesc = String(err?.description || err?.message || "Unknown error");
  const chatLabel = chatType === "private" ? "private" : "group";
  console.warn(`Failed sending with parse_mode, falling back to plain text | error: ${errDesc} | length: ${messageLength} | chat: ${chatLabel}`);
}

/**
 * Sends a message safely to Telegram, automatically splitting into multiple
 * messages if it exceeds Telegram limits, with mandatory plain-text fallback.
 */
export async function sendSafeMessage(
  ctx: Context,
  text: string,
  options: {
    parse_mode?: "HTML" | "Markdown" | "MarkdownV2";
    reply_markup?: any;
    reply_parameters?: any;
    _preformattedHtml?: boolean;
  } = { parse_mode: "HTML" }
) {
  const isHtml = !options.parse_mode || options.parse_mode === "HTML";
  const processedText =
    isHtml && !options._preformattedHtml ? markdownToTelegramHtml(text) : text;
  const chunks = splitMessage(processedText);
  const defaultReplyParams = ctx.message?.message_id
    ? { message_id: ctx.message.message_id, allow_sending_without_reply: true }
    : undefined;
  const replyParams = options.reply_parameters !== undefined ? options.reply_parameters : defaultReplyParams;

  const { _preformattedHtml, ...cleanOptions } = options;

  for (let i = 0; i < chunks.length; i++) {
    const isFirst = i === 0;
    const isLast = i === chunks.length - 1;
    const opts: any = {
      ...cleanOptions,
      parse_mode: isHtml ? "HTML" : cleanOptions.parse_mode,
      reply_markup: isLast ? cleanOptions.reply_markup : undefined,
      reply_parameters: isFirst ? replyParams : undefined,
    };
    try {
      await ctx.reply(chunks[i], opts);
    } catch (err: any) {
      const errMsg = String(err?.description || err?.message || "");
      const isButtonError = errMsg.includes("BUTTON_") || errMsg.includes("REPLY_MARKUP_");
      logHtmlFallback(err, chunks[i].length, ctx.chat?.type);

      const fallbackMarkup = isButtonError ? undefined : opts.reply_markup;
      const plainChunk = isHtml ? stripHtmlForPlainFallback(chunks[i]) || chunks[i] : chunks[i];
      try {
        await ctx.reply(plainChunk, {
          reply_markup: fallbackMarkup,
          reply_parameters: opts.reply_parameters,
          parse_mode: null as any,
          _rawText: true,
        });
      } catch (fallbackErr: any) {
        // If fallback with reply_markup failed, retry once more completely stripped of reply_markup
        if (fallbackMarkup) {
          console.warn("Fallback with reply_markup failed, retrying plain text without markup:", fallbackErr?.message);
          await ctx.reply(plainChunk, {
            reply_parameters: opts.reply_parameters,
            parse_mode: null as any,
            _rawText: true,
          }).catch((finalErr) => {
            console.error("Critical: Failed to deliver text message even without markup:", finalErr?.message);
          });
        } else {
          console.error("Critical: Failed to deliver plain text message:", fallbackErr?.message);
        }
      }
    }
    if (chunks.length > 1 && !isLast) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

/**
 * Safely updates an existing message with throttled edits to avoid Telegram 429 FloodWait.
 */
export class ThrottledStatusUpdater {
  private lastUpdate = 0;
  private pendingText: string | null = null;
  private timer: any = null;

  constructor(
    private ctx: Context,
    private messageId: number,
    private throttleMs = 700
  ) {}

  async update(text: string, parseMode: "HTML" | "Markdown" = "HTML") {
    const now = Date.now();
    this.pendingText = text;

    if (now - this.lastUpdate > this.throttleMs) {
      this.lastUpdate = now;
      await this.flush(parseMode);
    } else if (!this.timer) {
      this.timer = setTimeout(async () => {
        this.timer = null;
        this.lastUpdate = Date.now();
        await this.flush(parseMode);
      }, this.throttleMs - (now - this.lastUpdate));
    }
  }

  private async flush(parseMode: "HTML" | "Markdown") {
    if (!this.pendingText) return;
    const textToEdit = this.pendingText;
    this.pendingText = null;
    try {
      await this.ctx.api.editMessageText(this.ctx.chat!.id, this.messageId, textToEdit, {
        parse_mode: parseMode,
      });
    } catch (e: any) {
      // Ignore identical content edits or message not modified
      if (!String(e.message).includes("message is not modified")) {
        console.warn("Throttled edit failed:", e.message);
      }
    }
  }
}
