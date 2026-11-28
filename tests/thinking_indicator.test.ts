import { describe, expect, it } from "bun:test";
import { ThinkingIndicator, withThinkingIndicator } from "../src/utils/thinkingIndicator";

function createMockCtx(options: {
  chatType?: "private" | "supergroup";
  withDraftSupport?: boolean;
  draftShouldThrow?: boolean;
  editError?: any;
  updateId?: number;
} = {}) {
  const chatType = options.chatType ?? "private";
  const chatId = chatType === "private" ? 12345 : -100999888;

  const actions: string[] = [];
  const drafts: Array<{ chatId: number; draftId: number; text: string; other: any }> = [];
  const replies: Array<{ text: string; opts: any }> = [];
  const edits: Array<{ chatId: number; msgId: number; text: string; opts: any }> = [];
  const deletes: Array<{ chatId: number; msgId: number }> = [];

  const api: any = {
    editMessageText: async (cId: number, msgId: number, text: string, opts?: any) => {
      edits.push({ chatId: cId, msgId, text, opts });
      if (options.editError) {
        const err = options.editError;
        if (typeof err === "function") throw err(edits.length);
        throw err;
      }
      return true;
    },
    deleteMessage: async (cId: number, msgId: number) => {
      deletes.push({ chatId: cId, msgId });
      return true;
    },
  };

  if (options.withDraftSupport) {
    api.sendMessageDraft = async (cId: number, draftId: number, text: string, other?: any) => {
      drafts.push({ chatId: cId, draftId, text, other });
      if (options.draftShouldThrow) {
        throw new Error("Bad Request: method sendMessageDraft failed");
      }
      return true;
    };
  }

  const ctx: any = {
    update: { update_id: options.updateId ?? 4242 },
    chat: { id: chatId, type: chatType },
    message: { message_id: 77 },
    replyWithChatAction: async (action: string) => {
      actions.push(action);
    },
    reply: async (text: string, opts?: any) => {
      replies.push({ text, opts });
      return { message_id: 500 + replies.length, text };
    },
    api,
  };

  return { ctx, actions, drafts, replies, edits, deletes };
}

describe("ThinkingIndicator & sendMessageDraft", () => {
  it("uses sendMessageDraft with consistent non-zero draft_id and persistent typing in private chats", async () => {
    const { ctx, actions, drafts, replies } = createMockCtx({
      chatType: "private",
      withDraftSupport: true,
      updateId: 8888,
    });

    await withThinkingIndicator(
      {
        ctx,
        typingIntervalMs: 40,
        draftIntervalMs: 35,
      },
      async (indicator) => {
        expect(indicator.isDraftModeActive()).toBe(true);
        await new Promise((r) => setTimeout(r, 110));
        await indicator.deliverFinal("<b>پاسخ نهایی</b>", "پاسخ نهایی");
      }
    );

    expect(actions.length).toBeGreaterThanOrEqual(2);
    expect(actions.every((a) => a === "typing")).toBe(true);

    expect(drafts.length).toBeGreaterThanOrEqual(2);
    for (const d of drafts) {
      expect(d.draftId).toBe(8888);
      expect(d.draftId).toBeGreaterThan(0);
    }

    // No temporary status reply was created; final response was sent normally
    expect(replies.length).toBe(1);
    expect(replies[0]?.text).toContain("<b>پاسخ نهایی</b>");
    expect(replies[0]?.opts?.parse_mode).toBe("HTML");
  });

  it("falls back automatically to status message + editMessageText when sendMessageDraft throws", async () => {
    const { ctx, drafts, replies, edits } = createMockCtx({
      chatType: "private",
      withDraftSupport: true,
      draftShouldThrow: true,
    });

    await withThinkingIndicator(
      {
        ctx,
        statusIntervalMs: 40,
      },
      async (indicator) => {
        expect(drafts.length).toBe(1);
        expect(indicator.isDraftModeActive()).toBe(false);
        expect(replies.length).toBe(1); // temporary status message created
        await indicator.deliverFinal("<b>جواب نهایی</b>", "جواب نهایی");
      }
    );

    expect(edits.some((e) => e.text === "<b>جواب نهایی</b>" && e.opts?.parse_mode === "HTML")).toBe(true);
  });

  it("never calls sendMessageDraft in group chats and uses status message edits instead", async () => {
    const { ctx, actions, drafts, replies, edits } = createMockCtx({
      chatType: "supergroup",
      withDraftSupport: true,
    });

    await withThinkingIndicator(
      {
        ctx,
        typingIntervalMs: 40,
        statusIntervalMs: 40,
      },
      async (indicator) => {
        expect(indicator.isDraftModeActive()).toBe(false);
        await new Promise((r) => setTimeout(r, 90));
        await indicator.deliverFinal("<b>پاسخ گروهی</b>", "پاسخ گروهی");
      }
    );

    expect(drafts.length).toBe(0);
    expect(actions.length).toBeGreaterThanOrEqual(2);
    expect(replies.length).toBe(1);
    expect(edits.length).toBeGreaterThanOrEqual(1);
    expect(edits[edits.length - 1]?.text).toBe("<b>پاسخ گروهی</b>");
  });

  it("silently handles 'message is not modified' and respects FloodWait retry_after", async () => {
    const { ctx, edits } = createMockCtx({
      chatType: "supergroup",
      editError: (callIdx: number) => {
        if (callIdx === 1) {
          const err: any = new Error("Bad Request: message is not modified");
          err.description = "Bad Request: message is not modified";
          return err;
        }
        const floodErr: any = new Error("Too Many Requests: retry after 2");
        floodErr.parameters = { retry_after: 2 };
        return floodErr;
      },
    });

    const indicator = new ThinkingIndicator({
      ctx,
      statusIntervalMs: 25,
      typingIntervalMs: 1000,
    });

    await indicator.start();
    await new Promise((r) => setTimeout(r, 120));
    await indicator.stop();

    // After call 2 triggers retry_after: 2s, subsequent interval ticks must back off instead of spamming edits
    expect(edits.length).toBeLessThanOrEqual(2);
  });

  it("cancels and awaits background timers in finally when wrapped function throws", async () => {
    const { ctx, actions, drafts } = createMockCtx({
      chatType: "private",
      withDraftSupport: true,
    });

    await expect(
      withThinkingIndicator(
        {
          ctx,
          typingIntervalMs: 20,
          draftIntervalMs: 20,
        },
        async () => {
          await new Promise((r) => setTimeout(r, 50));
          throw new Error("Simulated LLM failure");
        }
      )
    ).rejects.toThrow("Simulated LLM failure");

    const actionsAfterStop = actions.length;
    const draftsAfterStop = drafts.length;

    await new Promise((r) => setTimeout(r, 80));

    // Zero timer leaks after finally block
    expect(actions.length).toBe(actionsAfterStop);
    expect(drafts.length).toBe(draftsAfterStop);
  });
});
