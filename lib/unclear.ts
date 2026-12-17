import { and, eq, inArray, sql } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { getSetting } from "@/lib/settings";
import { toAsciiDigits } from "@/lib/text";

const { questionAttempts: attempts } = schema;

/** The admin's list of other ways people write an answer: question key → what they write → the stored value it means. */
export type AnswerWords = Record<string, { word: string; value: unknown }[]>;

export const WHATSAPP_KEY = "contact_whatsapp";
export const PHOTO_SEND_KEY = "photo_send";
export const PHOTO_CONSENT_KEY = "photo_consent";

/** Skipped questions are not asked again; "dismissed" is one the admin took off the list without an answer. */
const SKIPPED = ["skipped", "dismissed"];

/** "Un-maried!!" and "unmaried" are the same word. Bengali digits, punctuation, emoji, case and repeated Latin letters do not matter. */
export function normalizeWord(text: string): string {
  return toAsciiDigits(text.normalize("NFC")).toLowerCase()
    .replace(/([a-z])\1+/g, "$1")
    .replace(/[-'’]/g, "")
    .replace(/[\p{P}\p{S}\p{Extended_Pictographic}​-‍️]/gu, " ")
    .replace(/\s+/g, " ").trim();
}

export const loadAnswerWords = () => getSetting<AnswerWords>("answer_words");

/** The value the admin gave this exact wording, or undefined. The whole text must match, so "not single" is never read as "single". */
export function wordValue(words: AnswerWords, questionKey: string, text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  const t = normalizeWord(text);
  return t ? words[questionKey]?.find((w) => normalizeWord(w.word) === t)?.value : undefined;
}

const rowOf = (phone: string, questionKey: string) => and(eq(attempts.phone, phone), eq(attempts.questionKey, questionKey));

export async function loadAttempts(phone: string) {
  const rows = await db().select().from(attempts).where(eq(attempts.phone, phone));
  return {
    skipped: new Set(rows.filter((r) => SKIPPED.includes(r.status)).map((r) => r.questionKey)),
    asks: new Map(rows.map((r) => [r.questionKey, r.askedIn.length])),
  };
}

/** Notes that a reply to `messageId` asked this question. The same message counts once, so a retried step is harmless. Returns the count. */
export async function recordAsk(phone: string, questionKey: string, questionText: string, messageId: string): Promise<number> {
  const [row] = await db().insert(attempts).values({ phone, questionKey, questionText, askedIn: [messageId] }).onConflictDoUpdate({
    target: [attempts.phone, attempts.questionKey],
    set: {
      questionText,
      askedIn: sql`CASE WHEN ${messageId} = ANY(${attempts.askedIn}) THEN ${attempts.askedIn} ELSE array_append(${attempts.askedIn}, ${messageId}) END`,
    },
  }).returning({ askedIn: attempts.askedIn });
  return row!.askedIn.length;
}

/** Keeps a reply that gave no usable answer, for the admin page. Only for a question that was really asked. */
export async function recordUnclearReply(phone: string, questionKey: string, messageId: string, text: string) {
  if (!text.trim()) return;
  const entry = JSON.stringify([{ messageId, text: text.trim().slice(0, 500), at: new Date().toISOString() }]);
  await db().update(attempts).set({ replies: sql`${attempts.replies} || ${entry}::jsonb` })
    .where(and(rowOf(phone, questionKey), sql`NOT ${attempts.replies} @> ${JSON.stringify([{ messageId }])}::jsonb`));
}

export async function markSkipped(phone: string, questionKey: string) {
  await db().update(attempts).set({ status: "skipped", skippedAt: new Date() }).where(and(rowOf(phone, questionKey), eq(attempts.status, "open")));
}

/** The question has an answer now: nothing left to count, and a skipped one leaves the admin page. */
export async function markAnswered(phone: string, questionKey: string) {
  await db().delete(attempts).where(and(rowOf(phone, questionKey), eq(attempts.status, "open")));
  await db().update(attempts).set({ status: "answered", resolvedAt: new Date() }).where(and(rowOf(phone, questionKey), inArray(attempts.status, SKIPPED)));
}
