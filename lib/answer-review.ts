import { and, eq } from "drizzle-orm";
import { inngest } from "@/inngest/client";
import { db, schema } from "@/lib/db";
import { allLocations, allDistricts } from "@/lib/matching/districts";
import { type Question, saveAnswer, validateAnswer } from "@/lib/profile";
import { setSetting } from "@/lib/settings";
import { loadAnswerWords, markAnswered, normalizeWord, WHATSAPP_KEY } from "@/lib/unclear";

const { questionAttempts: attempts, users } = schema;

export type ReviewQuestion = Pick<Question, "key" | "bengaliText" | "fieldType" | "options">;

/** Not in the question bank, but asked the same way and answered in as many spellings. */
export const WHATSAPP_QUESTION: ReviewQuestion = {
  key: WHATSAPP_KEY, bengaliText: "নম্বরটিতে কি WhatsApp আছে?", fieldType: "select", options: [{ value: "yes", label: "হ্যাঁ" }, { value: "no", label: "না" }],
};

/** What a word can mean for this question. "free" = typed by the admin (a number or a range); null = any text is already accepted. */
export function meanings(q: ReviewQuestion): { value: string; label: string }[] | "free" | null {
  switch (q.fieldType) {
    case "select": case "multiselect": return (q.options ?? []) as { value: string; label: string }[];
    case "district": return allDistricts().map((d) => ({ value: d.slug, label: d.bn }));
    case "location_list": return allLocations();
    case "number": case "range": return "free";
    default: return null;
  }
}

export function meaningLabel(q: ReviewQuestion, value: unknown): string {
  const list = meanings(q);
  if (value && typeof value === "object" && "min" in value && "max" in value) return `${value.min}-${value.max}`;
  return (Array.isArray(value) ? value : [value]).map((v) => (Array.isArray(list) ? list.find((m) => m.value === v)?.label : undefined) ?? String(v)).join(", ");
}

async function reviewQuestion(key: string): Promise<ReviewQuestion> {
  if (key === WHATSAPP_KEY) return WHATSAPP_QUESTION;
  const [q] = await db().select().from(schema.questions).where(eq(schema.questions.key, key));
  if (!q) throw new Error("প্রশ্নটি আর নেই");
  return q;
}

/**
 * Teaches BS that `word` means `meaning` for a question, then settles every skipped question it explains: the
 * customer the admin was looking at (`attemptId`), and everyone who wrote exactly this. Returns how many.
 */
export async function addAnswerWord(args: { questionKey: string; word: string; meaning: string; attemptId?: string }): Promise<number> {
  const q = await reviewQuestion(args.questionKey);
  if (meanings(q) === null) throw new Error("এই প্রশ্নে যেকোনো লেখা উত্তরই নেওয়া হয়, শব্দ লাগবে না");
  const word = args.word.trim();
  const norm = normalizeWord(word);
  if (!norm || word.length > 200) throw new Error("শব্দটি লিখুন (সর্বোচ্চ ২০০ অক্ষর)");
  const meaning = validateAnswer(q, args.meaning);
  if (!meaning.ok) throw new Error("অর্থটি এই প্রশ্নের জন্য সঠিক নয়");
  // "male" must never come to mean "female": the question's own answers keep their meaning.
  const already = validateAnswer(q, word);
  if (already.ok && JSON.stringify(already.value) !== JSON.stringify(meaning.value)) {
    throw new Error(`BS এই লেখাটি আগে থেকেই বোঝে: ${meaningLabel(q, already.value)}`);
  }

  const words = await loadAnswerWords();
  const others = (words[q.key] ?? []).filter((w) => normalizeWord(w.word) !== norm);
  await setSetting("answer_words", { ...words, [q.key]: [...others, { word, value: meaning.value }] });

  const rows = await db().select().from(attempts).where(and(eq(attempts.questionKey, q.key), eq(attempts.status, "skipped")));
  let settled = 0;
  for (const row of rows) {
    if (row.id !== args.attemptId && !row.replies.some((r) => normalizeWord(r.text) === norm)) continue;
    if (q.key === WHATSAPP_KEY) {
      await db().update(users).set({ contactHasWhatsapp: meaning.value === "yes", updatedAt: new Date() }).where(eq(users.phone, row.phone));
      await markAnswered(row.phone, q.key);
    } else {
      const res = await saveAnswer({ phone: row.phone, questionKey: q.key, value: meaning.value, source: "asked", confidence: 0.95, keepCompletion: true });
      if (!res.ok) throw new Error(res.error);
      await inngest.send({ name: "profile/updated", data: { phone: row.phone } });
    }
    settled++;
  }
  return settled;
}

/** Answers already saved with the word stay as they are. */
export async function removeAnswerWord(questionKey: string, word: string) {
  const words = await loadAnswerWords();
  await setSetting("answer_words", { ...words, [questionKey]: (words[questionKey] ?? []).filter((w) => w.word !== word) });
}

export async function dismissUnclear(id: string) {
  await db().update(attempts).set({ status: "dismissed", resolvedAt: new Date() }).where(and(eq(attempts.id, id), eq(attempts.status, "skipped")));
}
