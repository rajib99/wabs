import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { type LLMProvider, setAiForTests } from "@/lib/ai";
import { MockEmbedder } from "@/lib/ai/embedder";
import { MockLLMProvider } from "@/lib/ai/mock-llm";
import { runAgentTurn } from "@/lib/conversation/agent";
import { sendQueued } from "@/lib/conversation/outbound";
import { handleImage, preflight } from "@/lib/conversation/pipeline";
import { db, schema } from "@/lib/db";
import { confirmProfilePhoto } from "@/lib/photos";
import { inbound, makeMatch, makeUser, outbound } from "./helpers";

const P = "+8801711000701";
const OTHER = "+8801711000702";
const FB = "fb:7701";
const usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
const me = async (phone = P) => (await db().select().from(schema.users).where(eq(schema.users.phone, phone)))[0]!;
const say = async (text: string, phone = P) => preflight((await inbound(phone, text)).id);
const sendPhotos = async (n: number, phone = P) => {
  for (let i = 0; i < n; i++) await handleImage((await inbound(phone, "", "image", { mediaKey: `t/${crypto.randomUUID()}.jpg`, mediaMime: "image/jpeg" })).id);
};
/** An LLM that makes the given tool calls, then replies with a fixed text. */
const scripted = (calls: [string, unknown][], reply = "ধন্যবাদ।"): LLMProvider => {
  let round = 0;
  return { chat: async () => round++ === 0 && calls.length
    ? { content: null, toolCalls: calls.map(([name, args], i) => ({ id: `c${i}`, name, arguments: JSON.stringify(args) })), usage }
    : { content: reply, toolCalls: [], usage } };
};
const turn = async (phone: string, text: string, llm: LLMProvider) => {
  setAiForTests({ llm, embedder: new MockEmbedder() });
  const res = await runAgentTurn(phone, (await inbound(phone, text)).id, text);
  await sendQueued(res.replyKey, {});
  return res;
};
const dropAnswer = (phone: string, key: string) =>
  db().delete(schema.profileAnswers).where(and(eq(schema.profileAnswers.phone, phone), eq(schema.profileAnswers.questionKey, key)));
const questionText = async (key: string) => (await db().select().from(schema.questions).where(eq(schema.questions.key, key)))[0]!.bengaliText;
const newMale = () => makeUser(FB, "male", {}, {
  contactPhone: null, contactPhoneVerified: false, contactPhoneSource: null, contactHasWhatsapp: null, photoStepDone: false, profileComplete: false,
});

afterEach(() => setAiForTests({ llm: new MockLLMProvider() }));

describe("a male profile always reaches the number, WhatsApp and photo steps", () => {
  it("a vague answer to the job question is accepted, not asked again", async () => {
    await newMale(); await dropAnswer(FB, "job_details");
    const res = await turn(FB, "bank e chakri kori", scripted([["save_answer", { question_key: "job_details", value: "ব্যাংকে চাকরি", source: "asked", confidence: 0.6 }]]));
    expect(res).toMatchObject({ profileCompleted: true, requestPhone: true });
    expect((await outbound(FB)).at(-1)).toContain("মোবাইল নম্বর");
  });
  it("an uncertain answer that was confirmed once completes the profile", async () => {
    await newMale();
    await db().update(schema.profileAnswers).set({ confidence: 0.6 }).where(and(eq(schema.profileAnswers.phone, FB), eq(schema.profileAnswers.questionKey, "education")));
    await turn(FB, "ok", scripted([], "আপনার শিক্ষাগত যোগ্যতা কি স্নাতক?"));
    expect((await me(FB)).profileComplete).toBe(false); // the double-check has just been asked
    const res = await turn(FB, "ji", scripted([]));
    expect((await me(FB)).profileComplete).toBe(true);
    expect(res).toMatchObject({ profileCompleted: true, requestPhone: true });
  });
  it("someone already stuck is moved on by their next message", async () => {
    await newMale(); // every answer is there, yet the profile was never marked complete
    expect(await say("hi", FB)).toBe("done");
    expect((await me(FB)).profileComplete).toBe(true);
    expect((await outbound(FB)).at(-1)).toContain("মোবাইল নম্বর");
  });
  it("is asked for photos after the WhatsApp answer, exactly like a female profile", async () => {
    for (const [phone, gender] of [[P, "male"], [OTHER, "female"]] as const) {
      await makeUser(phone, gender, {}, { contactHasWhatsapp: null, photoStepDone: false });
      await say("হ্যাঁ", phone);
      expect((await outbound(phone)).at(-1), gender).toContain("এক বা একাধিক ছবি");
    }
  });
});

describe("one photo permission, however many photos", () => {
  const asks = async () => (await outbound(P)).filter((t) => t.includes("দেখাতে পারি")).length;
  it("three photos at the photo step get one question, and one yes finishes", async () => {
    await makeUser(P, "male", {}, { photoStepDone: false });
    await sendPhotos(3);
    expect(await db().select().from(schema.photos)).toHaveLength(3);
    expect(await outbound(P)).toHaveLength(1);
    expect(await asks()).toBe(1);
    await say("হ্যাঁ");
    expect(await me()).toMatchObject({ photoStepDone: true, photoShareConsent: true });
    expect(await asks()).toBe(1);
  });
  it("three photos after onboarding get one question, and one yes covers them all", async () => {
    await makeUser(P, "male", {}, { photoShareConsent: true });
    await sendPhotos(3);
    expect(await outbound(P)).toHaveLength(1);
    await confirmProfilePhoto(P, true);
    expect((await db().select().from(schema.photos)).every((p) => p.ownerConfirmedAt)).toBe(true);
  });
  it("a photo sent later while the question is open is acknowledged without asking again", async () => {
    await makeUser(P, "male", {}, { photoStepDone: false });
    await sendPhotos(1);
    await db().update(schema.photos).set({ createdAt: new Date(Date.now() - 600_000) });
    await sendPhotos(1);
    expect(await outbound(P)).toHaveLength(2);
    expect(await asks()).toBe(1);
  });
});

describe("'hi' after onboarding gives the match status", () => {
  const status = async (fields = {}, overrides = {}) => {
    await makeUser(P, "male", overrides, { photoDeclined: true, ...fields });
    expect(await say("hi")).toBe("done");
    return (await outbound(P)).at(-1)!;
  };
  it("no match yet", async () => { expect(await status()).toContain("এখনো উপযুক্ত প্রস্তাব পাওয়া যায়নি"); });
  it("number still being checked", async () => { expect(await status({ contactPhoneVerified: false })).toContain("যাচাই"); });
  it("under the legal age", async () => { expect(await status({}, { age: 19 })).toContain("২১"); });
  it("waiting for the other side, and both interested", async () => {
    await makeUser(OTHER, "female"); await makeUser(P, "male", {}, { photoDeclined: true });
    const m = await makeMatch(P, OTHER, "a_interested");
    await say("hi");
    expect((await outbound(P)).at(-1)).toContain("অন্য পক্ষের উত্তরের অপেক্ষায়");
    await db().update(schema.matches).set({ state: "both_interested" }).where(eq(schema.matches.id, m.id));
    await say("hello");
    expect((await outbound(P)).at(-1)).toContain("দুই পক্ষই আগ্রহী");
    await db().insert(schema.payments).values({ matchId: m.id, payerPhone: P, trxId: "AAAA222222", amount: 297, status: "pending" });
    await say("hello");
    expect((await outbound(P)).at(-1)).toContain("পেমেন্টের তথ্য পেয়েছি");
  });
  it("without a photo the status comes every time, the photo reminder only now and then", async () => {
    await makeUser(P, "male");
    await say("hi"); await say("hi");
    const [first, second] = (await outbound(P)).slice(-2);
    expect(first).toContain("এখনো উপযুক্ত প্রস্তাব"); expect(first).toContain("এখনো কোনো ছবি নেই");
    expect(second).toContain("এখনো উপযুক্ত প্রস্তাব"); expect(second).not.toContain("এখনো কোনো ছবি নেই");
  });
  it("the agent is offered no profile question once the profile is complete", async () => {
    await makeUser(P, "male"); // height and income were never answered (optional)
    const { buildContext } = await import("@/lib/conversation/context");
    const { context } = await buildContext(P, crypto.randomUUID(), "কী খবর");
    expect(context.questions.every((q) => q.answered)).toBe(true);
    expect(context.match_status).toContain("এখনো উপযুক্ত প্রস্তাব");
    const { executeTool } = await import("@/lib/conversation/tools");
    const state = { phone: P, messageId: crypto.randomUUID(), userText: "", profileChanged: false, profileCompleted: false, ended: null, photoAsked: false };
    expect(await executeTool("get_next_question", {}, state)).toMatchObject({ questions: [], profile_complete: true });
  });
});

describe("the same question is not asked again and again", () => {
  it("a less certain re-save never reopens a confident answer", async () => {
    await makeUser(P, "male");
    await turn(P, "ঠিক আছে", scripted([["save_answer", { question_key: "education", value: "bachelor", source: "volunteered", confidence: 0.5 }]]));
    expect((await me()).profileComplete).toBe(true);
  });
  it("an answer the model failed to save twice is stored as written", async () => {
    await newMale(); await dropAnswer(FB, "job_details");
    const q = await questionText("job_details");
    await db().insert(schema.messages).values({ phone: FB, direction: "outbound", type: "text", rawText: q, status: "sent" });
    await turn(FB, "ঢাকায় ব্যাংকে অফিসার", scripted([], q));
    expect((await outbound(FB)).at(-1)).toContain(q); // first miss: asked once more
    await turn(FB, "ঢাকায় ব্যাংকে অফিসার", scripted([], q));
    const reply = (await outbound(FB)).at(-1)!;
    expect(reply).not.toContain(q);
    expect(reply).toContain("মোবাইল নম্বর");
  });
  it("an uncertain answer is double-checked once, even when the check changes it", async () => {
    await newMale(); await dropAnswer(FB, "education");
    const save = (value: string): [string, unknown][] => [["save_answer", { question_key: "education", value, source: "asked", confidence: 0.6 }], ["get_next_question", {}]];
    await turn(FB, "honours mone hoy", scripted(save("bachelor")));
    expect((await me(FB)).profileComplete).toBe(false);
    const res = await turn(FB, "na, masters hote pare", scripted(save("masters")));
    expect(res.profileCompleted).toBe(true);
  });
  it("a spoken yes at the WhatsApp step counts, so it is not asked again", async () => {
    await makeUser(P, "male", {}, { contactHasWhatsapp: null, photoStepDone: false });
    const { contactVoiceReply } = await import("@/lib/conversation/pipeline");
    const m = await inbound(P, "", "voice", { transcript: "হ্যাঁ আছে" });
    expect(await contactVoiceReply(m.id)).toBe(true);
    expect(await contactVoiceReply(m.id)).toBe(true); // a retried step
    expect((await me()).contactHasWhatsapp).toBe(true);
    expect((await me()).photoStepDone).toBe(false);
    expect(await outbound(P)).toHaveLength(1);
  });
  it("a question from the user is never stored as an answer", async () => {
    await newMale(); await dropAnswer(FB, "job_details");
    const q = await questionText("job_details");
    for (let i = 0; i < 2; i++) await db().insert(schema.messages).values({ phone: FB, direction: "outbound", type: "text", rawText: q, status: "sent" });
    await turn(FB, "এটা কেন জানতে চান?", scripted([], q));
    expect((await me(FB)).profileComplete).toBe(false);
  });
});

describe("every answer is saved before the conversation moves on", () => {
  /** Like a model that chats along without saving, until it is told what the database still misses. */
  const forgetful = (onReminder: [string, unknown][], draft: string, final: string) => {
    const reminders: string[] = [];
    let saved = false;
    const llm: LLMProvider = { chat: async ({ messages }) => {
      const last = messages.at(-1)!;
      if (last.role === "system") {
        reminders.push(last.content);
        if (onReminder.length && !saved) {
          saved = true;
          return { content: null, toolCalls: onReminder.map(([name, args], i) => ({ id: `r${i}`, name, arguments: JSON.stringify(args) })), usage };
        }
      }
      return { content: saved || last.role === "system" ? final : draft, toolCalls: [], usage };
    } };
    return { llm, reminders };
  };
  const botAsked = (rawText: string) => db().insert(schema.messages).values({ phone: FB, direction: "outbound", type: "text", rawText, status: "sent" });
  const answer = async (key: string) => (await db().select().from(schema.profileAnswers)
    .where(and(eq(schema.profileAnswers.phone, FB), eq(schema.profileAnswers.questionKey, key))))[0]?.value;

  it("a reply that saved nothing is sent back once, and both answers are stored", async () => {
    await newMale();
    for (const k of ["marital_status", "district", "beauty_rating"]) await dropAnswer(FB, k);
    await botAsked("বৈবাহিক অবস্থা কী? আর নিজের জেলা কোনটি?");
    const { llm, reminders } = forgetful([
      ["save_answer", { question_key: "marital_status", value: "never_married", source: "asked", confidence: 0.95 }],
      ["save_answer", { question_key: "district", value: "rajshahi", source: "asked", confidence: 0.95 }],
    ], "ধন্যবাদ। এখন কোথায় থাকেন?", "ধন্যবাদ। দেখতে কেমন?");
    await turn(FB, "unmaried. Rajshahi", llm);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toContain("marital_status");
    expect(await answer("marital_status")).toBe("never_married");
    expect(await answer("district")).toBe("rajshahi");
    expect((await outbound(FB)).at(-1)).toBe("ধন্যবাদ। দেখতে কেমন?");
  });
  it("a rejected save counts as not saved", async () => {
    await newMale(); await dropAnswer(FB, "marital_status"); await dropAnswer(FB, "height_cm");
    await botAsked("বৈবাহিক অবস্থা কী?");
    const replies = [
      { content: null, toolCalls: [{ id: "a", name: "save_answer", arguments: JSON.stringify({ question_key: "marital_status", value: "unmaried", source: "asked", confidence: 0.9 }) }], usage },
      { content: "ধন্যবাদ। উচ্চতা কত?", toolCalls: [], usage },
      { content: null, toolCalls: [{ id: "b", name: "save_answer", arguments: JSON.stringify({ question_key: "marital_status", value: "never_married", source: "asked", confidence: 0.9 }) }], usage },
      { content: "ধন্যবাদ। উচ্চতা কত?", toolCalls: [], usage },
    ];
    await turn(FB, "unmaried", { chat: async () => replies.shift()! });
    expect(await answer("marital_status")).toBe("never_married");
  });
  it("saving one answer shows the model what is still missing", async () => {
    await newMale(); await dropAnswer(FB, "marital_status"); await dropAnswer(FB, "district");
    const { executeTool } = await import("@/lib/conversation/tools");
    const state = { phone: FB, messageId: (await inbound(FB, "Rajshahi")).id, userText: "", profileChanged: false, profileCompleted: false, ended: null, photoAsked: false };
    const res = await executeTool("save_answer", { question_key: "district", value: "rajshahi", source: "asked", confidence: 0.9 }, state) as { still_unanswered: { key: string }[] };
    expect(res.still_unanswered[0]?.key).toBe("marital_status");
  });
  it("never says everything is done while questions are open", async () => {
    await newMale(); await dropAnswer(FB, "marital_status");
    await botAsked("কেমন জীবনসঙ্গী চান?");
    await turn(FB, "Soft minded", scripted([], "ধন্যবাদ, সব তথ্য পেয়েছি।"));
    const reply = (await outbound(FB)).at(-1)!;
    expect(reply).not.toContain("সব তথ্য পেয়েছি");
    expect(reply).toContain(await questionText("marital_status"));
  });
  it("a reply to another question is never stored under the open one", async () => {
    await newMale(); await dropAnswer(FB, "job_details");
    const q = await questionText("job_details");
    await botAsked(q); await botAsked(q); await botAsked("উচ্চতা কত?");
    await turn(FB, "5 feet 8 inch", scripted([], "ধন্যবাদ।"));
    expect(await answer("job_details")).toBeUndefined();
  });
  it("a normal turn costs no extra model call", async () => {
    await newMale(); await dropAnswer(FB, "marital_status"); await dropAnswer(FB, "district");
    await botAsked("বৈবাহিক অবস্থা কী?");
    let n = 0;
    const inner = scripted([["save_answer", { question_key: "marital_status", value: "never_married", source: "asked", confidence: 0.95 }]], "নিজের জেলা কোনটি?");
    await turn(FB, "unmarried", { chat: (r) => { n++; return inner.chat(r); } });
    expect(n).toBe(2);
  });
});

describe("people who finished before the marital wish question", () => {
  it("are asked it on their next hi, once, and not while a proposal is open", async () => {
    const { sql } = await import("drizzle-orm");
    await makeUser(P, "male", {}, { photoDeclined: true });
    await db().execute(sql`DELETE FROM profile_answers WHERE phone = ${P} AND question_key = 'preferred_marital_status'`);
    await makeUser(OTHER, "female");
    const m = await makeMatch(P, OTHER, "a_interested");
    await say("hi");
    expect((await outbound(P)).at(-1)).not.toContain("শুধু অবিবাহিত");
    expect((await me()).profileComplete).toBe(true);
    await db().delete(schema.matches).where(eq(schema.matches.id, m.id));
    await say("hi");
    expect((await outbound(P)).at(-1)).toContain("শুধু অবিবাহিত");
    expect((await me()).profileComplete).toBe(false);
    const { saveAnswer } = await import("@/lib/profile");
    const res = await saveAnswer({ phone: P, questionKey: "preferred_marital_status", value: "শুধু অবিবাহিত", source: "asked", confidence: 0.95 });
    expect(res).toMatchObject({ ok: true, profileCompleted: true });
    await say("hi");
    expect((await outbound(P)).at(-1)).not.toContain("শুধু অবিবাহিত");
  });
  it("the migration adds the same question, right after the preferred age", async () => {
    const { readFileSync } = await import("node:fs");
    const { sql } = await import("drizzle-orm");
    const all = () => db().select().from(schema.questions).orderBy(schema.questions.order);
    const strip = (q: Awaited<ReturnType<typeof all>>[number]) => ({ ...q, order: 0 });
    const seeded = await all();
    await db().execute(sql`DELETE FROM questions WHERE key = 'preferred_marital_status'`);
    for (let i = 0; i < 2; i++) await db().execute(sql.raw(readFileSync("drizzle/0017_preferred_marital_status.sql", "utf8")));
    expect((await all()).map(strip)).toEqual(seeded.map(strip));
  });
});

describe("migration 0015", () => {
  it("brings stored default texts up to date once, and leaves admin edits alone", async () => {
    const { readFileSync } = await import("node:fs");
    const { sql } = await import("drizzle-orm");
    const { DEFAULT_MESSAGES, DEFAULT_SYSTEM_PROMPT } = await import("@/lib/settings-defaults");
    const { getSetting, setSetting } = await import("@/lib/settings");
    const run = async () => {
      for (const st of readFileSync("drizzle/0015_onboarding_no_repeats.sql", "utf8").split("--> statement-breakpoint")) await db().execute(sql.raw(st));
    };
    const old = "ছবিটি পেয়েছি, ধন্যবাদ। এটি কি আপনার (বা যাঁর জন্য পাত্র/পাত্রী খুঁজছেন তাঁর) প্রোফাইল ছবি? \"হ্যাঁ\" বা \"না\" লিখুন।";
    await setSetting("system_prompt", DEFAULT_SYSTEM_PROMPT.replace(/\n17\. .*/, ""));
    await setSetting("messages", { ...DEFAULT_MESSAGES, photo_received: old });
    await run(); await run();
    expect(await getSetting("system_prompt")).toBe(DEFAULT_SYSTEM_PROMPT);
    expect(await getSetting("messages")).toEqual(DEFAULT_MESSAGES);
    await setSetting("messages", { photo_received: "admin text" });
    await run();
    expect(await getSetting("messages")).toEqual({ photo_received: "admin text" });
  });
});
