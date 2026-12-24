import { eq, sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockChannelAdapter } from "@/lib/channel/mock";
import { loadHistory } from "@/lib/conversation/context";
import { fallbackText, preflight } from "@/lib/conversation/pipeline";
import { db, schema } from "@/lib/db";
import { getSetting, msg, setSetting } from "@/lib/settings";
import { inbound, makeUser, outbound } from "./helpers";

const P = "fb:7001";
const user = async () => (await db().select().from(schema.users).where(eq(schema.users.phone, P)))[0]!;
const step = async (text: string, type = "text") => preflight((await inbound(P, text, type)).id);
const choices = () => vi.spyOn(MockChannelAdapter.prototype, "sendChoices") as unknown as { mock: { calls: [string, string, string[]][] } } & ReturnType<typeof vi.fn>;
afterEach(() => vi.restoreAllMocks());

describe("yes/no buttons on the 18+ and privacy questions", () => {
  it("come with the question, its retry, and the privacy question; a tap reads as the answer", async () => {
    const spy = choices();
    await step("hi");
    await step("কি?"); // unclear: asked again
    await step("হ্যাঁ"); // the button's label
    await step("কি বলছেন"); // unclear: privacy asked again
    await step("হ্যাঁ");
    expect((await user()).status).toBe("active");
    expect(spy.mock.calls.map(([, text, c]) => [text.slice(0, 12), c])).toEqual([
      [(await msg("welcome_age_gate")).slice(0, 12), ["হ্যাঁ", "না"]],
      [(await msg("age_gate_retry")).slice(0, 12), ["হ্যাঁ", "না"]],
      [(await msg("consent_request")).slice(0, 12), ["হ্যাঁ", "না"]],
      [(await msg("consent_retry")).slice(0, 12), ["হ্যাঁ", "না"]],
    ]);
  });
  it("are read from the settings", async () => {
    await setSetting("yes_no_choices", ["জি", "না"]);
    const spy = choices();
    await step("hi");
    expect(spy.mock.calls[0]![2]).toEqual(["জি", "না"]);
    expect(await getSetting("yes_no_choices")).toEqual(["জি", "না"]);
  });
});

describe("several messages at once", () => {
  it("a tap on an ad (text plus card) gets the 18+ question once, nothing else", async () => {
    const first = await inbound(P, "আমি পাত্রী খুঁজছি");
    const second = await inbound(P, "হ্যালো");
    const card = await inbound(P, "", "other");
    for (const m of [first, second, card]) expect(await preflight(m.id)).toBe("done");
    expect(await outbound(P)).toEqual([await msg("welcome_age_gate")]);
    expect((await user()).status).toBe("awaiting_age");
    await step("হ্যাঁ");
    expect((await user()).status).toBe("awaiting_consent");
  });
  it("two quick yeses to the 18+ question do not also accept the privacy terms", async () => {
    await step("hi");
    const a = await inbound(P, "হ্যাঁ"), b = await inbound(P, "হ্যাঁ");
    await preflight(a.id); await preflight(b.id);
    expect((await user()).status).toBe("awaiting_consent");
    expect((await outbound(P)).length).toBe(2);
  });
});

describe("stickers, likes and voice notes", () => {
  it("before consent: one notice with the question and its buttons, not one per sticker", async () => {
    const spy = choices();
    await step("hi");
    await step("", "other"); await step("", "other");
    await step("", "voice");
    const out = await outbound(P);
    expect(out).toHaveLength(3);
    expect(out[1]).toBe(`${await msg("voice_before_consent")}\n\n${await msg("welcome_age_gate")}`);
    expect(out[2]).toBe(`${await msg("voice_not_supported")}\n\n${await msg("welcome_age_gate")}`);
    expect(spy).toHaveBeenCalledTimes(3);
    await step("", "voice");
    expect(await outbound(P)).toHaveLength(3);
  });
  it("after consent: one notice in a row, kept out of the AI's history, and a new one after something else", async () => {
    await makeUser(P, "male");
    const notice = await msg("unsupported_type");
    await step("", "other"); await step("", "other");
    expect(await outbound(P)).toEqual([notice]);
    const m = await inbound(P, "x");
    expect((await loadHistory(P, m.id)).items.some((h) => h.content === notice)).toBe(false);
    await db().insert(schema.messages).values({ phone: P, direction: "outbound", type: "text", rawText: "অন্য কিছু", status: "sent" });
    await step("", "other");
    expect((await outbound(P)).filter((t) => t === notice)).toHaveLength(2);
    expect(notice).not.toContain("ভয়েস");
  });
});

describe("when the AI cannot answer", () => {
  it("an unfinished profile gets its next question; otherwise the usual apology", async () => {
    await makeUser(P, "male", {}, { profileComplete: false });
    await db().execute(sql`DELETE FROM profile_answers WHERE question_key = 'religion'`);
    const text = await fallbackText(P);
    expect(text.startsWith(await msg("fallback_next_question"))).toBe(true);
    expect(text).toContain("ধর্ম");
    expect(await db().select().from(schema.questionAttempts)).toHaveLength(0); // not counted as an ask
    await db().update(schema.users).set({ profileComplete: true }).where(eq(schema.users.phone, P));
    expect(await fallbackText(P)).toBe(await msg("fallback"));
  });
});

describe("the migration", () => {
  const run = () => db().execute(sql.raw(readFileSync("drizzle/0020_chat_fixes.sql", "utf8")));
  it("fixes the old file notice, and leaves one the admin wrote alone", async () => {
    const messages = await getSetting<Record<string, string>>("messages");
    await setSetting("messages", { ...messages, unsupported_type: "দুঃখিত, এই ধরনের ফাইল আমি বুঝতে পারি না। লিখে বা ভয়েসে জানান।" });
    await run();
    expect(await msg("unsupported_type")).toBe("দুঃখিত, এই ধরনের ফাইল আমি বুঝতে পারি না। দয়া করে লিখে জানান।");
    await setSetting("messages", { ...messages, unsupported_type: "নিজের লেখা" });
    await run();
    expect(await msg("unsupported_type")).toBe("নিজের লেখা");
  });
});

describe("blocking someone", () => {
  const Q = "fb:7002";
  it("tells them once, closes their open proposals, and answers nothing after", async () => {
    const { blockUser } = await import("@/lib/safety");
    const { makeMatch } = await import("./helpers");
    await makeUser(P, "male"); await makeUser(Q, "female");
    const match = await makeMatch(P, Q, "offered_to_both");
    expect(await blockUser(P, "admin@x", { notify: true })).toEqual({ told: "sent", closed: 1 });
    expect(await outbound(P)).toEqual([await msg("blocked_notice")]);
    expect(await outbound(Q)).toContain(await msg("match_closed"));
    expect((await db().select().from(schema.matches).where(eq(schema.matches.id, match.id)))[0]!.state).toBe("declined");
    expect((await user()).blocked).toBe(true);
    expect(await step("এই যে, উত্তর দাও")).toBe("done");
    expect(await outbound(P)).toHaveLength(1);
    await expect(blockUser(P, "admin@x", { notify: true })).rejects.toThrow();
  });
  it("without the message, or past Messenger's 24 hours, nothing is sent", async () => {
    const { blockUser } = await import("@/lib/safety");
    await makeUser(P, "male");
    expect(await blockUser(P, "admin@x", { notify: false })).toEqual({ told: "not_sent", closed: 0 });
    await makeUser(Q, "female", {}, { lastInboundAt: new Date(Date.now() - 48 * 3600_000) });
    expect((await blockUser(Q, "admin@x", { notify: true })).told).toBe("skipped_window");
    expect((await db().select().from(schema.messages).where(eq(schema.messages.status, "sent")))).toHaveLength(0);
  });
});
