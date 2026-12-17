import { and, desc, eq, isNull, lt, notInArray, notLike, or } from "drizzle-orm";
import { pendingContactStep } from "@/lib/conversation/contact";
import { VOICE_NOTICE_KEY } from "@/lib/conversation/context";
import { db, schema } from "@/lib/db";
import { stepFor, visibleMatches } from "@/lib/matches";
import { hasAnyPhoto } from "@/lib/photos";
import { type MessageKey, msg } from "@/lib/settings";
import { loadAnswerWords, PHOTO_CONSENT_KEY, PHOTO_SEND_KEY, WHATSAPP_KEY, wordValue } from "@/lib/unclear";

type Meaning = { value: string; label: string; /** The plain reply it stands for; the rest of the app then handles that. */ say: string };
export type ChatQuestion = {
  key: string; stage: "start" | "contact" | "match"; bengaliText: string; fieldType: "select" | "text"; options: Meaning[];
  /** The messages that ask it. */
  askedBy: MessageKey[];
  /** Its words are specific enough to be understood whatever was asked last, as long as the person is at this point. */
  anytime?: boolean;
};

const m = (value: string, label: string, say = label): Meaning => ({ value, label, say });
const YES_NO = [m("yes", "হ্যাঁ"), m("no", "না")];

/** Every question BS asks outside the question bank, in the order people meet them. */
export const CHAT_QUESTIONS: ChatQuestion[] = [
  { key: "gate_age", stage: "start", bengaliText: "যাঁর জন্য পাত্র/পাত্রী খোঁজা হচ্ছে, তাঁর বয়স কি ১৮ বছর বা তার বেশি?", fieldType: "select", options: YES_NO, askedBy: ["welcome_age_gate", "age_gate_retry"] },
  { key: "gate_consent", stage: "start", bengaliText: "আমাদের তথ্য নীতিতে কি রাজি?", fieldType: "select", options: YES_NO, askedBy: ["consent_request", "consent_retry"] },

  { key: "contact_number", stage: "contact", bengaliText: "মোবাইল নম্বর দিন।", fieldType: "text", options: [], askedBy: ["phone_request", "phone_retry"] },
  { key: WHATSAPP_KEY, stage: "contact", bengaliText: "নম্বরটিতে কি WhatsApp আছে?", fieldType: "select", options: YES_NO, askedBy: ["whatsapp_question", "whatsapp_retry"] },
  { key: PHOTO_SEND_KEY, stage: "contact", bengaliText: "এক বা একাধিক ছবি পাঠান।", fieldType: "select", askedBy: ["photo_step_request", "photo_step_retry", "photo_reminder"],
    options: [m("yes", "হ্যাঁ, পাঠাচ্ছি", "হ্যাঁ"), m("later", "পরে দেব"), m("refuse", "ছবি দেব না")] },
  { key: "photo_mine", stage: "contact", bengaliText: "পাঠানো ছবি কি আপনার প্রোফাইল ছবি?", fieldType: "select", options: YES_NO, askedBy: ["photo_received"] },
  { key: PHOTO_CONSENT_KEY, stage: "contact", bengaliText: "প্রস্তাবের পক্ষকে বিস্তারিতের সঙ্গে আপনার ছবি দেখাতে পারি?", fieldType: "select", options: YES_NO, askedBy: ["photo_consent_only", "photo_consent_question", "photo_step_received"] },

  { key: "match_offer", stage: "match", bengaliText: "একটি প্রস্তাব পাওয়া গেছে। বিস্তারিত জানতে চান?", fieldType: "select", askedBy: ["match_offer", "match_offer_b"],
    options: [m("yes", "হ্যাঁ, দেখতে চাই", "হ্যাঁ, বিস্তারিত দেখতে চাই"), m("no", "না, দেখতে চাই না", "না, এই প্রস্তাব দেখতে চাই না")] },
  { key: "match_interest", stage: "match", bengaliText: "প্রস্তাবটি কেমন লাগল?", fieldType: "select", anytime: true, askedBy: ["match_details", "match_other_interested", "status_viewing"],
    options: [m("interested", "আগ্রহী"), m("decline", "আগ্রহী নই"), m("photo", "ছবি দেখতে চাই"), m("number", "ফোন নম্বর চাই")] },
  { key: "photo_more", stage: "match", bengaliText: "আরও ছবি দেখতে চান?", fieldType: "select", options: [m("yes", "আরও ছবি")], askedBy: ["photo_more_available"] },
  { key: "photo_request", stage: "match", bengaliText: "প্রস্তাবের পক্ষ আপনার ছবি দেখতে চেয়েছেন। অনুমতি দেবেন?", fieldType: "select", options: YES_NO, askedBy: ["photo_request_to_owner"] },
  { key: "match_question", stage: "match", bengaliText: "প্রস্তাবের পক্ষ আপনাকে একটি প্রশ্ন করেছেন। উত্তর দিন।", fieldType: "text", options: [], askedBy: ["match_question_to_owner"] },
  { key: "match_number", stage: "match", bengaliText: "দুই পক্ষই আগ্রহী। ফোন নম্বর চান?", fieldType: "select", anytime: true, askedBy: ["match_accepted", "status_both_interested", "number_shared_notice"],
    options: [m("number", "ফোন নম্বর চাই"), m("decline", "আগ্রহী নই")] },
  { key: "payment", stage: "match", bengaliText: "bKash-এ টাকা পাঠিয়ে Transaction ID দিন।", fieldType: "text", options: [], askedBy: ["number_payment_request"] },
  { key: "more_matches", stage: "match", bengaliText: "কথা কেমন হলো? আরও প্রস্তাব দেখতে চান?", fieldType: "select", askedBy: ["call_followup", "status_paused"],
    options: [m("yes", "হ্যাঁ, আরও প্রস্তাব চাই"), m("no", "না, এখন আর প্রস্তাব চাই না")] },
];

/** Does this sent text contain the message, whatever was filled in for its {placeholders}? */
async function asks(sent: string, key: MessageKey): Promise<boolean> {
  const parts = (await msg(key)).split(/\{\w+\}/).map((p) => p.trim()).filter((p) => p.length >= 8);
  return parts.length > 0 && parts.every((p) => sent.includes(p));
}

type User = typeof schema.users.$inferSelect;

/**
 * The questions a message written at `before` can be an answer to, likeliest first. What BS said last decides. Only
 * when that was no known question does the person's place in the flow decide, and never for a photo permission:
 * that word must answer that very question.
 */
async function openChatQuestions(user: User, before: Date): Promise<ChatQuestion[]> {
  const { messages } = schema;
  const byKey = (key: string) => CHAT_QUESTIONS.find((q) => q.key === key)!;
  if (user.status === "awaiting_age") return [byKey("gate_age")];
  if (user.status === "awaiting_consent") return [byKey("gate_consent")];
  if (user.status !== "active") return [];
  const step = pendingContactStep(user);
  if (step === "whatsapp") return [byKey(WHATSAPP_KEY)];
  if (step === "photo") return [byKey((await hasAnyPhoto(user.phone)) ? PHOTO_CONSENT_KEY : PHOTO_SEND_KEY)];

  const [last] = await db().select({ text: messages.rawText }).from(messages).where(and(
    eq(messages.phone, user.phone), eq(messages.direction, "outbound"), lt(messages.createdAt, before), notInArray(messages.status, ["failed", "skipped_window"]),
    or(isNull(messages.dedupeKey), notLike(messages.dedupeKey, `${VOICE_NOTICE_KEY}%`)),
  )).orderBy(desc(messages.createdAt)).limit(1);
  const asked: ChatQuestion[] = [];
  for (const q of CHAT_QUESTIONS) {
    for (const key of q.askedBy) if (last?.text && (await asks(last.text, key))) { asked.push(q); break; }
  }
  if (!user.profileComplete || step) return asked;

  const here = (await visibleMatches(user.phone)).flatMap((match) => {
    const at = stepFor(match, user.phone);
    return at === "offered" ? ["match_offer"] : at === "viewing" ? ["match_interest"] : at === "both_interested" || at === "number_shared" ? ["match_number"] : [];
  });
  if (user.matchingPaused) here.push("more_matches");
  return [...asked, ...[...new Set(here)].map(byKey).filter((q) => !asked.includes(q) && (q.anytime || !asked.length))];
}

/**
 * What the person meant: when the whole message is one of the admin's words for the question they are answering, the
 * plain reply it stands for ("dekhan vai" → "হ্যাঁ, বিস্তারিত দেখতে চাই"). Otherwise the text as it is.
 */
export async function meantText(user: User, text: string, before: Date): Promise<string> {
  const words = await loadAnswerWords();
  if (!text.trim() || !CHAT_QUESTIONS.some((q) => wordValue(words, q.key, text) !== undefined)) return text;
  for (const q of await openChatQuestions(user, before)) {
    const value = wordValue(words, q.key, text);
    const meaning = q.options.find((o) => o.value === value);
    if (meaning) return meaning.say;
  }
  return text;
}

/** The admin's words for the questions open now, with what each one means: for sentences that contain one. */
export async function wordingsNow(user: User, before: Date): Promise<Record<string, string>> {
  const words = await loadAnswerWords();
  if (!CHAT_QUESTIONS.some((q) => words[q.key]?.length)) return {};
  return Object.fromEntries((await openChatQuestions(user, before)).reverse().flatMap((q) =>
    (words[q.key] ?? []).flatMap((w) => { const o = q.options.find((x) => x.value === w.value); return o ? [[w.word, o.say]] : []; })));
}
