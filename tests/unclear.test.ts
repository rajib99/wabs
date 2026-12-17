import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { type LLMProvider, setAiForTests } from "@/lib/ai";
import { MockEmbedder } from "@/lib/ai/embedder";
import { MockLLMProvider } from "@/lib/ai/mock-llm";
import { addAnswerWord, dismissUnclear, removeAnswerWord } from "@/lib/answer-review";
import { CHAT_QUESTIONS, meantText } from "@/lib/chat-questions";
import { runAgentTurn } from "@/lib/conversation/agent";
import { buildContext } from "@/lib/conversation/context";
import { sendQueued } from "@/lib/conversation/outbound";
import { preflight } from "@/lib/conversation/pipeline";
import { db, schema } from "@/lib/db";
import { findMatches } from "@/lib/matching/find";
import { getNextQuestion, saveAnswer } from "@/lib/profile";
import { eraseUser } from "@/lib/safety";
import { photoRequestText } from "@/lib/photos";
import { msg, setSetting } from "@/lib/settings";
import { loadAnswerWords, normalizeWord, wordValue } from "@/lib/unclear";
import { inbound, makeMatch, makeUser, outbound, sentEvents } from "./helpers";

const P = "fb:8801";
const Q = "fb:8802";
const usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
const me = async (phone = P) => (await db().select().from(schema.users).where(eq(schema.users.phone, phone)))[0]!;
const attempt = async (key: string, phone = P) =>
  (await db().select().from(schema.questionAttempts).where(and(eq(schema.questionAttempts.phone, phone), eq(schema.questionAttempts.questionKey, key))))[0];
const answer = async (key: string, phone = P) =>
  (await db().select().from(schema.profileAnswers).where(and(eq(schema.profileAnswers.phone, phone), eq(schema.profileAnswers.questionKey, key))))[0]?.value;
const text = async (key: string) => (await db().select().from(schema.questions).where(eq(schema.questions.key, key)))[0]!.bengaliText;
/** A model that never manages to save anything and always replies with this. */
const lost = (reply: string): LLMProvider => ({ chat: async () => ({ content: reply, toolCalls: [], usage }) });
const turn = async (t: string, llm: LLMProvider, phone = P) => {
  setAiForTests({ llm, embedder: new MockEmbedder() });
  const m = await inbound(phone, t);
  const res = await runAgentTurn(phone, m.id, t);
  await sendQueued(res.replyKey, {});
  return { ...res, id: m.id, reply: (await outbound(phone)).at(-1)! };
};
/** Mid-onboarding: everything answered except these. The first one has just been asked, once. */
const onboarding = async (missing: string[], phone = P, gender: "male" | "female" = "male") => {
  await makeUser(phone, gender, {}, { profileComplete: false, profileCompletedAt: null, contactPhone: null, contactPhoneVerified: false, contactHasWhatsapp: null, photoStepDone: false });
  for (const k of missing) await db().delete(schema.profileAnswers).where(and(eq(schema.profileAnswers.phone, phone), eq(schema.profileAnswers.questionKey, k)));
  if (missing.includes("gender")) await db().update(schema.users).set({ gender: null }).where(eq(schema.users.phone, phone));
  const greeting = await inbound(phone, "hi");
  await preflight(greeting.id);
};
const asked = async (q: string, phone = P) => (await outbound(phone)).filter((t) => t.includes(q)).length;

afterEach(() => setAiForTests({ llm: new MockLLMProvider() }));

describe("a question is asked at most three times", () => {
  it("is skipped after the third unclear reply, and the next one is asked", async () => {
    await onboarding(["marital_status", "district"]);
    const [q, next] = [await text("marital_status"), await text("district")];
    await turn("xx aa", lost(q));
    await turn("xx bb", lost(q));
    expect(await asked(q)).toBe(3);
    expect((await attempt("marital_status"))!.status).toBe("open");
    const { reply } = await turn("xx cc", lost(q));
    expect(await asked(q)).toBe(3);
    expect(reply).toContain("আপাতত থাক");
    expect(reply).toContain(next);
    const row = (await attempt("marital_status"))!;
    expect(row.status).toBe("skipped");
    expect(row.replies.map((r) => r.text)).toEqual(["xx aa", "xx bb", "xx cc"]);
    expect((await getNextQuestion(P))!.key).toBe("district");
    const { context } = await buildContext(P, crypto.randomUUID(), "x");
    expect(context.questions.find((x) => x.key === "marital_status")!.answered).toBe(true);
  });
  it("also when the model asks it in other words", async () => {
    await onboarding(["marital_status", "district"]);
    for (const t of ["xx", "yy", "zz"]) await turn(t, lost("আপনি কি বিবাহিত, একটু জানাবেন"));
    expect((await attempt("marital_status"))!.status).toBe("skipped");
    expect((await outbound(P)).at(-1)).toContain(await text("district"));
  });
  it("a greeting does not buy a fourth ask", async () => {
    await onboarding(["marital_status", "district"]);
    const q = await text("marital_status");
    for (let i = 0; i < 5; i++) await preflight((await inbound(P, "hi")).id);
    expect(await asked(q)).toBe(3);
    expect(await asked(await text("district"))).toBe(3);
  });
  it("a retried step does not count twice", async () => {
    await onboarding(["marital_status", "district"]);
    const q = await text("marital_status");
    const { id } = await turn("xx", lost(q));
    await runAgentTurn(P, id, "xx");
    const row = (await attempt("marital_status"))!;
    expect(row.askedIn).toHaveLength(2);
    expect(row.replies).toHaveLength(1);
  });
  it("still answers what the person asked when it moves on", async () => {
    await onboarding(["marital_status", "district"]);
    const q = await text("marital_status");
    for (let i = 0; i < 2; i++) await turn("xx", lost(q));
    const { reply } = await turn("keno jante chan?", lost("সঠিক প্রস্তাব খুঁজতে এটি লাগে। আপনি কি অবিবাহিত?"));
    expect(reply).toContain("সঠিক প্রস্তাব খুঁজতে এটি লাগে।");
    expect(reply).not.toContain("আপনি কি অবিবাহিত?");
    expect(reply).toContain(await text("district"));
  });
  it("skipping the last question finishes the profile; without a gender nobody is matched or told it is their age", async () => {
    await onboarding(["gender"]);
    const q = await text("gender");
    for (const t of ["xx", "yy"]) await turn(t, lost(q));
    const res = await turn("zz", lost(q));
    expect(res).toMatchObject({ profileCompleted: true, requestPhone: true });
    expect(res.reply).toContain("মোবাইল নম্বর");
    await db().update(schema.users).set({ contactPhone: "+8801711000881", contactPhoneVerified: true, contactHasWhatsapp: true, photoStepDone: true, photoDeclined: true }).where(eq(schema.users.phone, P));
    await makeUser(Q, "female", {}, { contactPhone: "+8801711000882", contactPhoneVerified: true });
    expect(await findMatches(P)).toEqual([]);
    await preflight((await inbound(P, "hi")).id);
    expect((await outbound(P)).at(-1)).toContain("ঠিকমতো বুঝতে পারিনি");
  });
  it("an answer given later on their own takes it off the list", async () => {
    await onboarding(["marital_status", "district"]);
    for (const t of ["xx", "yy", "zz"]) await turn(t, lost(await text("marital_status")));
    await saveAnswer({ phone: P, questionKey: "marital_status", value: "divorced", source: "volunteered", confidence: 0.95 });
    expect((await attempt("marital_status"))!.status).toBe("answered");
  });
  it("the limit is a setting", async () => {
    await setSetting("max_question_asks", 1);
    await onboarding(["marital_status", "district"]);
    await turn("xx", lost(await text("marital_status")));
    expect((await attempt("marital_status"))!.status).toBe("skipped");
  });
  it("erasing a person erases their replies", async () => {
    await onboarding(["marital_status"]);
    await turn("xx", lost(await text("marital_status")));
    await eraseUser(P);
    expect(await db().select().from(schema.questionAttempts)).toHaveLength(0);
  });
});

describe("the WhatsApp and photo questions", () => {
  const say = async (t: string) => { await preflight((await inbound(P, t)).id); return (await outbound(P)).at(-1)!; };
  it("WhatsApp is skipped after three unclear replies, then photos are asked for", async () => {
    setAiForTests({ llm: lost("unclear") });
    await makeUser(P, "male", {}, { contactPhone: "+8801711000881", contactPhoneVerified: true, contactHasWhatsapp: null, photoStepDone: false });
    await say("xx"); await say("yy");
    expect((await me()).contactHasWhatsapp).toBeNull();
    expect(await say("zz")).toContain("এক বা একাধিক ছবি");
    expect((await me()).contactHasWhatsapp).toBe(false);
    expect((await attempt("contact_whatsapp"))!.status).toBe("skipped");
    expect(sentEvents().some((e) => e.name === "profile/updated")).toBe(true);
    expect(await addAnswerWord({ questionKey: "contact_whatsapp", word: "zz", meaning: "yes" })).toBe(1);
    expect((await me()).contactHasWhatsapp).toBe(true);
  });
  it("an added word answers WhatsApp at once", async () => {
    setAiForTests({ llm: lost("unclear") });
    await addAnswerWord({ questionKey: "contact_whatsapp", word: "ase to", meaning: "yes" });
    await makeUser(P, "male", {}, { contactPhone: "+8801711000881", contactPhoneVerified: true, contactHasWhatsapp: null, photoStepDone: false });
    await say("Ase to!");
    expect((await me()).contactHasWhatsapp).toBe(true);
  });
  it("unclear photo permission never becomes a yes", async () => {
    await makeUser(P, "male", {}, { contactPhone: "+8801711000881", contactPhoneVerified: true, photoStepDone: false });
    await db().insert(schema.photos).values({ phone: P, r2Key: "t/a.jpg", ownerConfirmedAt: new Date() });
    await say("xx"); await say("yy");
    expect((await me()).photoStepDone).toBe(false);
    await say("zz");
    expect(await me()).toMatchObject({ photoStepDone: true, photoShareConsent: false });
  });
  it("without a photo the step ends, and can still be done later", async () => {
    await makeUser(P, "male", {}, { contactPhone: "+8801711000881", contactPhoneVerified: true, photoStepDone: false });
    await say("xx"); await say("yy"); await say("zz");
    expect(await me()).toMatchObject({ photoStepDone: true, photoShareConsent: null, photoDeclined: false });
  });
});

describe("similar words", () => {
  it("ignore case, punctuation and repeated letters, but only match the whole reply", async () => {
    expect(normalizeWord(" Un-Marrried!! 👍")).toBe(normalizeWord("unmaried"));
    expect(normalizeWord("৩০ বছর।")).toBe("30 বছর");
    const words = { marital_status: [{ word: "single", value: "never_married" }] };
    expect(wordValue(words, "marital_status", "Single.")).toBe("never_married");
    expect(wordValue(words, "marital_status", "not single")).toBeUndefined();
    expect(wordValue(words, "religion", "single")).toBeUndefined();
  });
  it("are understood without the model, and the next question follows", async () => {
    await addAnswerWord({ questionKey: "marital_status", word: "biye hoyni", meaning: "never_married" });
    await onboarding(["marital_status", "district"]);
    const next = await text("district");
    const { reply } = await turn("Biye hoyni", lost(next));
    expect(await answer("marital_status")).toBe("never_married");
    expect(reply).toBe(next);
    expect(await attempt("marital_status")).toBeUndefined();
  });
  it("completing the profile by a word asks for the number next", async () => {
    await addAnswerWord({ questionKey: "marital_status", word: "biye hoyni", meaning: "never_married" });
    await onboarding(["marital_status"]);
    const res = await turn("biye hoyni", lost("ধন্যবাদ। আপনার মোবাইল নম্বর দিন।"));
    expect(res).toMatchObject({ profileCompleted: true, requestPhone: true });
    expect(res.reply.match(/মোবাইল নম্বর/g)).toHaveLength(1);
  });
  it("are shown to the model and accepted from it", async () => {
    await addAnswerWord({ questionKey: "preferred_education", word: "mastars", meaning: "masters" });
    await onboarding(["preferred_education"]);
    const { context } = await buildContext(P, crypto.randomUUID(), "x");
    expect(context.questions.find((q) => q.key === "preferred_education")!.similar_words).toEqual({ mastars: ["masters"] });
    await saveAnswer({ phone: P, questionKey: "preferred_education", value: ["mastars", "phd"], source: "asked", confidence: 0.9 });
    expect(await answer("preferred_education")).toEqual(["masters", "phd"]);
  });
  it("work for districts, numbers and ranges", async () => {
    await addAnswerWord({ questionKey: "district", word: "Dhakka", meaning: "dhaka" });
    await addAnswerWord({ questionKey: "age", word: "tirish", meaning: "৩০" });
    await addAnswerWord({ questionKey: "preferred_age_range", word: "bish theke tirish", meaning: "20-30" });
    const words = await loadAnswerWords();
    expect([wordValue(words, "district", "dhakka"), wordValue(words, "age", "Tirish"), wordValue(words, "preferred_age_range", "bish theke tirish")]).toEqual(["dhaka", 30, { min: 20, max: 30 }]);
  });
  it("cannot turn one known answer into another, or carry an impossible meaning", async () => {
    await expect(addAnswerWord({ questionKey: "gender", word: "male", meaning: "female" })).rejects.toThrow("পুরুষ");
    await expect(addAnswerWord({ questionKey: "age", word: "sotero", meaning: "17" })).rejects.toThrow();
    await expect(addAnswerWord({ questionKey: "name", word: "x", meaning: "y" })).rejects.toThrow();
    await expect(addAnswerWord({ questionKey: "gender", word: " !! ", meaning: "male" })).rejects.toThrow();
    expect(await loadAnswerWords()).toEqual({});
  });
  it("adding one settles this customer and everyone who wrote the same, and nobody else", async () => {
    const R = "fb:8803";
    for (const [phone, t] of [[P, "ami ekla"], [Q, "Ami ekla!"], [R, "jani na"]] as const) {
      await onboarding(["marital_status", "district"], phone);
      for (let i = 0; i < 3; i++) await turn(t, lost(await text("marital_status")), phone);
    }
    expect(await addAnswerWord({ questionKey: "marital_status", word: "ami ekla", meaning: "never_married", attemptId: (await attempt("marital_status"))!.id })).toBe(2);
    expect([await answer("marital_status"), await answer("marital_status", Q), await answer("marital_status", R)]).toEqual(["never_married", "never_married", undefined]);
    expect((await attempt("marital_status", R))!.status).toBe("skipped");
    await dismissUnclear((await attempt("marital_status", R))!.id);
    expect((await getNextQuestion(R))!.key).toBe("district"); // off the list, and still not asked again
    await removeAnswerWord("marital_status", "ami ekla");
    expect(await loadAnswerWords()).toEqual({ marital_status: [] });
  });
  it("settling a finished profile keeps it in matching and looks for a match", async () => {
    await onboarding(["job_type", "job_details"]);
    for (const t of ["xx", "yy", "zz"]) await turn(t, lost(await text("job_type")));
    expect((await me()).profileComplete).toBe(true);
    sentEvents().length = 0;
    expect(await addAnswerWord({ questionKey: "job_type", word: "zz", meaning: "private" })).toBe(1);
    expect((await me()).profileComplete).toBe(true); // job_details is open now, but that does not take them out
    expect(sentEvents()).toEqual([expect.objectContaining({ name: "profile/updated", data: { phone: P } })]);
  });
});

describe("similar words for the questions outside the profile", () => {
  const A = "+8801711000891";
  const B = "+8801711000892";
  const sendBot = (t: string, phone = A) => db().insert(schema.messages).values({ phone, direction: "outbound", type: "text", rawText: t, status: "sent" });
  const meant = async (t: string, phone = A) => meantText(await me(phone), t, (await inbound(phone, t)).createdAt);
  const couple = async (state: string) => {
    await makeUser(A, "male", {}, { photoDeclined: true }); await makeUser(B, "female");
    const match = await makeMatch(A, B, state);
    if (state === "offered_to_both") await db().update(schema.matches).set({ stateTimestamps: { offered_to_a: "x", offered_to_b: "x" } }).where(eq(schema.matches.id, match.id));
    return match;
  };
  const viaModel = async (t: string) => {
    let seen = "";
    setAiForTests({ llm: { chat: async (r) => { seen = r.messages.at(-1)!.content ?? ""; return { content: "ধন্যবাদ।", toolCalls: [], usage }; } }, embedder: new MockEmbedder() });
    const m = await inbound(A, t);
    expect(await preflight(m.id)).toBe("agent");
    await runAgentTurn(A, m.id, t);
    return seen;
  };

  it("every yes/no message BS can send belongs to a listed question", async () => {
    const { DEFAULT_MESSAGES } = await import("@/lib/settings-defaults");
    const listed = new Set<string>(CHAT_QUESTIONS.flatMap((q) => q.askedBy));
    const missing = Object.entries(DEFAULT_MESSAGES).filter(([k, t]) => /"হ্যাঁ" বা "না"/.test(t) && !listed.has(k)).map(([k]) => k);
    expect(missing).toEqual([]);
  });
  it("the 18+ and privacy questions", async () => {
    setAiForTests({ llm: lost("unclear") });
    await addAnswerWord({ questionKey: "gate_age", word: "boro hoise", meaning: "yes" });
    await addAnswerWord({ questionKey: "gate_consent", word: "apotti nai", meaning: "yes" });
    for (const t of ["hi", "apotti nai"]) await preflight((await inbound(P, t)).id);
    expect((await me()).status).toBe("awaiting_age"); // a word counts only for its own question
    await preflight((await inbound(P, "Boro hoise!")).id);
    expect((await me()).status).toBe("awaiting_consent");
    await preflight((await inbound(P, "apotti nai")).id);
    expect((await me()).status).toBe("active");
  });
  it("a match offer, and how they liked it", async () => {
    await addAnswerWord({ questionKey: "match_offer", word: "dekhan vai", meaning: "yes" });
    await addAnswerWord({ questionKey: "match_interest", word: "valo lagse", meaning: "interested" });
    const match = await couple("offered_to_both");
    expect(await meant("valo lagse")).toBe("valo lagse"); // not opened yet
    expect(await viaModel("Dekhan vai")).toBe("হ্যাঁ, বিস্তারিত দেখতে চাই");
    const [stored] = await db().select().from(schema.messages).where(and(eq(schema.messages.phone, A), eq(schema.messages.rawText, "Dekhan vai")));
    expect(stored).toBeDefined(); // the admin still sees what was really written
    await db().update(schema.matches).set({ stateTimestamps: { offered_to_a: "x", offered_to_b: "x", shown_to_a: "x" } }).where(eq(schema.matches.id, match.id));
    expect(await viaModel("valo lagse")).toBe("আগ্রহী");
    expect(await meant("dekhan vai")).toBe("dekhan vai");
  });
  it("the number once both are interested, and more proposals after the call", async () => {
    await addAnswerWord({ questionKey: "match_number", word: "lagbe", meaning: "number" });
    await addAnswerWord({ questionKey: "more_matches", word: "aro den", meaning: "yes" });
    await couple("both_interested");
    expect(await meant("lagbe")).toBe("ফোন নম্বর চাই");
    expect(await meant("aro den")).toBe("aro den");
    await sendBot(await msg("call_followup"));
    expect(await meant("aro den")).toBe("হ্যাঁ, আরও প্রস্তাব চাই");
  });
  it("a photo permission only as the answer to that very question", async () => {
    await addAnswerWord({ questionKey: "photo_request", word: "dekhte paren", meaning: "yes" });
    const match = await couple("both_interested");
    await db().insert(schema.photos).values({ phone: A, r2Key: "t/a.jpg", ownerConfirmedAt: new Date() });
    await db().update(schema.users).set({ photoShareConsent: false }).where(eq(schema.users.phone, A));
    const [req] = await db().insert(schema.photoRequests).values({ matchId: match.id, requester: B, owner: A, status: "pending" }).returning();
    const status = async () => (await db().select().from(schema.photoRequests))[0]!.status;
    await sendBot("আজ আবহাওয়া ভালো।");
    expect(await meant("dekhte paren")).toBe("dekhte paren");
    await sendBot(await photoRequestText(req!));
    await preflight((await inbound(A, "dekhte paren")).id);
    expect(await status()).toBe("approved");
  });
  it("photo words never change a permission from the admin page", async () => {
    await makeUser(A, "male", {}, { photoStepDone: false });
    await db().insert(schema.photos).values({ phone: A, r2Key: "t/a.jpg", ownerConfirmedAt: new Date() });
    for (const t of ["xx", "yy", "zz"]) await preflight((await inbound(A, t)).id);
    const row = (await attempt("photo_consent", A))!;
    expect(row.status).toBe("skipped");
    expect(await addAnswerWord({ questionKey: "photo_consent", word: "zz", meaning: "yes", attemptId: row.id })).toBe(0);
    expect((await me(A)).photoShareConsent).toBe(false);
    expect((await attempt("photo_consent", A))!.status).toBe("dismissed");
  });
  it("'later' at the photo step", async () => {
    await addAnswerWord({ questionKey: "photo_send", word: "kalke dei", meaning: "later" });
    await makeUser(A, "male", {}, { photoStepDone: false });
    await preflight((await inbound(A, "kalke dei")).id);
    expect((await me(A)).photoStepDone).toBe(true);
  });
  it("a plain no, a greeting or STOP cannot be given another meaning", async () => {
    for (const [word, meaning] of [["na", "yes"], ["hi", "yes"], ["stop", "no"]] as const) {
      await expect(addAnswerWord({ questionKey: "photo_request", word, meaning })).rejects.toThrow();
    }
    await expect(addAnswerWord({ questionKey: "payment", word: "x", meaning: "y" })).rejects.toThrow();
  });
  it("the model sees the words of the open question, for longer sentences", async () => {
    await addAnswerWord({ questionKey: "match_interest", word: "valo lagse", meaning: "interested" });
    await couple("shown_to_a");
    const { context } = await buildContext(A, crypto.randomUUID(), "x");
    expect(context.similar_words).toEqual({ "valo lagse": "আগ্রহী" });
  });
});
