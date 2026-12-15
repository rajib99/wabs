import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { setAiForTests } from "@/lib/ai";
import { MockEmbedder } from "@/lib/ai/embedder";
import { runAgentTurn } from "@/lib/conversation/agent";
import { sendQueued } from "@/lib/conversation/outbound";
import { documentNotRead, parseTypedPhone, preflight } from "@/lib/conversation/pipeline";
import { db, schema } from "@/lib/db";
import { inbound, makeUser, outbound } from "./helpers";

const P = "+8801711000601";

describe("profiles are built only by questions", () => {
  it("consent is followed by the first profile question, not a biodata offer", async () => {
    await db().insert(schema.users).values({ phone: P, status: "awaiting_consent", lastInboundAt: new Date() });
    expect(await preflight((await inbound(P, "হ্যাঁ")).id)).toBe("done");
    const [first] = (await db().select().from(schema.questions).orderBy(schema.questions.order)).filter((q) => q.active);
    const text = (await outbound(P)).at(-1)!;
    expect(text).toContain("প্রশ্ন");
    expect(text).toContain(first!.bengaliText);
    expect(text).not.toContain("বায়োডাটা");
  });
  it("a file is not downloaded or read: the user is asked to answer the questions", async () => {
    await makeUser(P, "male", {}, { profileComplete: false });
    const m = await inbound(P, "", "document", { mediaId: "https://cdn.fbsbx.com/v/biodata.pdf", mediaMime: "application/pdf" });
    expect(await preflight(m.id)).toBe("document");
    await documentNotRead(m.id);
    expect((await outbound(P)).at(-1)).toContain("ফাইল থেকে তথ্য নিই না");
    const [row] = await db().select().from(schema.messages).where(eq(schema.messages.id, m.id));
    expect(row!.mediaKey).toBeNull(); // nothing was stored
  });
});

describe("contact number comes last", () => {
  it("finds a typed number inside a sentence", () => {
    expect(parseTypedPhone("আমার নম্বর ০১৭১২-৩৪৫৬৭৮, ফোন দিবেন")).toBe("+8801712345678");
    expect(parseTypedPhone("+8801712345678")).toBe("+8801712345678");
    expect(parseTypedPhone("নম্বর +880 1712 345678")).toBe("+8801712345678");
    expect(parseTypedPhone("বয়স ২৮")).toBeNull();
  });

  it("answering the last question appends the number request, with the share button", async () => {
    const fb = "fb:7001";
    await makeUser(fb, "male", {}, { contactPhone: null, contactPhoneVerified: false, contactPhoneSource: null, contactHasWhatsapp: null, profileComplete: false });
    await db().delete(schema.profileAnswers).where(eq(schema.profileAnswers.questionKey, "family_details"));
    setAiForTests({ embedder: new MockEmbedder() });
    // The mock LLM saves the answer to the question it last asked.
    await db().insert(schema.messages).values({ phone: fb, direction: "outbound", type: "text", rawText: "পরিবার সম্পর্কে একটু বলুন (বাবা-মা, ভাই-বোন, পারিবারিক অবস্থা)।", status: "sent" });
    const m = await inbound(fb, "বাবা-মা ও দুই ভাই");
    const res = await runAgentTurn(fb, m.id, "বাবা-মা ও দুই ভাই");
    expect(res).toMatchObject({ profileCompleted: true, requestPhone: true });
    await sendQueued(res.replyKey, { requestPhone: res.requestPhone });
    expect((await outbound(fb)).at(-1)).toContain("মোবাইল নম্বর");
  });

  it("on a phone-number identity only the WhatsApp question is asked, then the photo step", async () => {
    await makeUser(P, "male", {}, { contactHasWhatsapp: null, photoStepDone: false });
    const m = await inbound(P, "হ্যাঁ");
    expect(await preflight(m.id)).toBe("done");
    expect((await db().select().from(schema.users).where(eq(schema.users.phone, P)))[0]!.contactHasWhatsapp).toBe(true);
    expect((await outbound(P)).at(-1)).toContain("এক বা একাধিক ছবি");
    expect(await preflight((await inbound(P, "না")).id)).toBe("done"); // no photo now
    expect((await outbound(P)).join("\n")).toContain("প্রোফাইল সম্পূর্ণ");
  });
});

describe("picking up where they left off", () => {
  const greet = async (phone: string, text = "hi") => preflight((await inbound(phone, text)).id);
  it("recognises greetings, and not answers", async () => {
    const { isGreeting } = await import("@/lib/safety");
    for (const t of ["hi", "Hiii!", "হ্যালো ভাই", "আসসালামু আলাইকুম", "Assalamu alaikum", "slm", "👋", "আছেন?", "good morning"]) expect(isGreeting(t), t).toBe(true);
    for (const t of ["২৮", "hi amar boyos 28", "ঢাকা", "হ্যাঁ", "আমার নাম রহিম", "নম্বর দিন"]) expect(isGreeting(t), t).toBe(false);
  });
  it("a greeting mid-profile gets the next unanswered question at once, without the agent", async () => {
    await makeUser(P, "male", { income_range: "20k_40k", height_cm: 168 }, { profileComplete: false });
    await db().delete(schema.profileAnswers).where(eq(schema.profileAnswers.questionKey, "skin_color"));
    expect(await greet(P, "আসসালামু আলাইকুম")).toBe("done");
    const [skin] = await db().select().from(schema.questions).where(eq(schema.questions.key, "skin_color"));
    const text = (await outbound(P)).at(-1)!;
    expect(text).toContain("আবার স্বাগতম");
    expect(text).toContain(skin!.bengaliText);
  });
  it("an answer mid-profile still goes to the agent, which is told the next question", async () => {
    await makeUser(P, "male", { income_range: "20k_40k", height_cm: 168 }, { profileComplete: false });
    await db().delete(schema.profileAnswers).where(eq(schema.profileAnswers.questionKey, "beauty_rating"));
    expect(await greet(P, "৭")).toBe("agent");
    const { buildContext } = await import("@/lib/conversation/context");
    expect((await buildContext(P, crypto.randomUUID(), "৭")).context.next_question?.key).toBe("beauty_rating");
  });
  it("a greeting at the contact steps repeats that step's question", async () => {
    await makeUser(P, "male", {}, { contactHasWhatsapp: null });
    expect(await greet(P)).toBe("done");
    expect((await outbound(P)).at(-1)).toContain("WhatsApp");
  });
  it("after the profile: a question from the other side, then an unopened offer", async () => {
    const { askOtherParty, getMatch } = await import("@/lib/matches");
    const { makeMatch } = await import("./helpers");
    const OTHER = "+8801711000602";
    await makeUser(P, "female"); await makeUser(OTHER, "male");
    const m = await makeMatch(OTHER, P, "both_interested");
    await askOtherParty(OTHER, m.id, "উনি কি চাকরি করতে চান?");
    expect(await greet(P)).toBe("done");
    expect((await outbound(P)).at(-1)).toContain("চাকরি করতে চান");

    const THIRD = "+8801711000603";
    await makeUser(THIRD, "female");
    const offered = await makeMatch(THIRD, OTHER, "offered_to_a");
    expect((await getMatch(offered.id))!.state).toBe("offered_to_a");
    expect(await greet(THIRD, "হ্যালো")).toBe("done");
    expect((await outbound(THIRD)).at(-1)).toContain("বিস্তারিত জানতে চান");
  });
  it("with nothing waiting, a greeting is answered with the match status", async () => {
    await makeUser(P, "male", {}, { photoDeclined: true });
    expect(await greet(P)).toBe("done");
    expect((await outbound(P)).at(-1)).toContain("এখনো উপযুক্ত প্রস্তাব");
  });
});

describe("the profile photo", () => {
  const atPhotoStep = () => makeUser(P, "male", {}, { photoStepDone: false });
  const say = async (text: string) => preflight((await inbound(P, text)).id);
  const me = async () => (await db().select().from(schema.users).where(eq(schema.users.phone, P)))[0]!;
  const addPhoto = async () => db().insert(schema.photos).values({ phone: P, r2Key: "t/p.jpg", ownerConfirmedAt: new Date() });

  it("tells a refusal to share any photo apart from 'no' to who may see it", async () => {
    const { isPhotoRefusal } = await import("@/lib/photos");
    for (const t of ["ছবি দেব না", "আমি ছবি দিতে চাই না", "chobi dibo na", "no photo", "photo share korbo na", "I won't share my photo"]) expect(isPhotoRefusal(t), t).toBe(true);
    for (const t of ["না", "হ্যাঁ", "পরে ছবি দেব", "ছবি পাঠাচ্ছি", "no", "ok"]) expect(isPhotoRefusal(t), t).toBe(false);
  });
  it("without a photo, 'later' finishes onboarding; a greeting gets the status, and the photo reminder once it is due", async () => {
    await atPhotoStep();
    expect(await say("পরে দেব")).toBe("done");
    const u = await me();
    expect(u).toMatchObject({ photoStepDone: true, photoShareConsent: null, photoDeclined: false });
    expect(u.photoRemindedAt).toBeTruthy();
    expect((await outbound(P)).join("\n")).toContain("প্রোফাইল সম্পূর্ণ");
    expect(await say("hi")).toBe("done");
    expect((await outbound(P)).at(-1)).toContain("এখনো উপযুক্ত প্রস্তাব");
    expect((await outbound(P)).at(-1)).not.toContain("এখনো কোনো ছবি নেই"); // they just said "later"
    await db().update(schema.users).set({ photoRemindedAt: new Date(Date.now() - 25 * 3600_000) }).where(eq(schema.users.phone, P));
    await say("hi");
    expect((await outbound(P)).at(-1)).toContain("এখনো কোনো ছবি নেই");
  });
  it("a photo sent at the step is acknowledged with the consent question; the answer finishes onboarding", async () => {
    await atPhotoStep();
    const { handleImage } = await import("@/lib/conversation/pipeline");
    const img = await inbound(P, "", "image", { mediaKey: "t/step.jpg", mediaMime: "image/jpeg" });
    await handleImage(img.id);
    const ack = (await outbound(P)).at(-1)!;
    expect(ack).toContain("পেয়েছি");
    expect(ack).toContain("দেখাতে পারি");
    expect(await say("হ্যাঁ")).toBe("done");
    expect(await me()).toMatchObject({ photoStepDone: true, photoShareConsent: true });
  });
  it("a photo sent after onboarding is followed by the consent question, which needs an explicit yes", async () => {
    await makeUser(P, "male", {}, { photoShareConsent: null });
    setAiForTests({ embedder: new MockEmbedder() });
    await db().insert(schema.photos).values({ phone: P, r2Key: "t/late.jpg" });
    const m = await inbound(P, "হ্যাঁ");
    const res = await runAgentTurn(P, m.id, "হ্যাঁ"); // the mock answers "is this your photo?" with confirm_profile_photo
    await sendQueued(res.replyKey, {});
    expect((await outbound(P)).at(-1)).toContain("দেখাতে পারি");
    const { setPhotoConsent } = await import("@/lib/photos");
    expect(await setPhotoConsent(P, true, "পরে দেখি")).toMatchObject({ ok: false });
    expect(await setPhotoConsent(P, true, "হ্যাঁ দেখাতে পারেন")).toMatchObject({ ok: true });
    expect((await me()).photoShareConsent).toBe(true);
  });
  it("someone who already sent a photo is asked only who may see it, and is not reminded", async () => {
    await atPhotoStep(); await addPhoto();
    const { contactQuestion } = await import("@/lib/conversation/contact");
    const q = await contactQuestion("photo", await me());
    expect(q).toContain("আগেই পেয়েছি");
    expect(q).not.toContain("এক বা একাধিক ছবি");
    await say("না");
    expect((await me()).photoShareConsent).toBe(false);
    expect((await outbound(P)).join("\n")).not.toContain("এখনো কোনো ছবি নেই");
    expect(await say("hi")).toBe("done");
    expect((await outbound(P)).at(-1)).toContain("এখনো উপযুক্ত প্রস্তাব");
    expect((await outbound(P)).at(-1)).not.toContain("ছবি");
  });
  it("a plain refusal stops the reminders for good, until they send a photo after all", async () => {
    await atPhotoStep();
    expect(await say("ছবি দেব না")).toBe("done");
    expect(await me()).toMatchObject({ photoDeclined: true, photoStepDone: true, photoShareConsent: false });
    expect((await outbound(P)).join("\n")).toContain("আর জিজ্ঞেস করব না");
    expect(await say("hi")).toBe("done");
    expect((await outbound(P)).at(-1)).not.toContain("ছবি"); // no reminder
    await db().insert(schema.photos).values({ phone: P, r2Key: "t/q.jpg" });
    const { confirmProfilePhoto } = await import("@/lib/photos");
    await confirmProfilePhoto(P, true);
    expect((await me()).photoDeclined).toBe(false);
  });
  it("in normal chat the reminder is added at most once per photo_reminder_hours", async () => {
    await makeUser(P, "male");
    setAiForTests({ embedder: new MockEmbedder() });
    const turn = async () => {
      const m = await inbound(P, "ধন্যবাদ");
      const res = await runAgentTurn(P, m.id, "ধন্যবাদ");
      await sendQueued(res.replyKey, {});
      return (await outbound(P)).at(-1)!;
    };
    expect(await turn()).toContain("এখনো কোনো ছবি নেই");
    expect(await turn()).not.toContain("এখনো কোনো ছবি নেই");
    await db().update(schema.users).set({ photoRemindedAt: new Date(Date.now() - 25 * 3600_000) }).where(eq(schema.users.phone, P));
    expect(await turn()).toContain("এখনো কোনো ছবি নেই");
  });
});
