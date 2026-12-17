import { and, eq } from "drizzle-orm";
import { inngest } from "@/inngest/client";
import { CHAT_QUESTIONS } from "@/lib/chat-questions";
import { db, schema } from "@/lib/db";
import { allLocations, allDistricts } from "@/lib/matching/districts";
import { type Question, saveAnswer, validateAnswer } from "@/lib/profile";
import { isGreeting, isStopCommand, parseYesNo } from "@/lib/safety";
import { setSetting } from "@/lib/settings";
import { loadAnswerWords, markAnswered, normalizeWord, WHATSAPP_KEY } from "@/lib/unclear";

const { questionAttempts: attempts, users } = schema;

export type ReviewQuestion = Pick<Question, "key" | "bengaliText" | "fieldType" | "options">;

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
  const chat = CHAT_QUESTIONS.find((q) => q.key === key);
  if (chat) return chat;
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
  if (meanings(q) === null) throw new Error("এই প্রশ্নে শব্দ যোগ করার দরকার নেই");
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

  if (isGreeting(word) || isStopCommand(word)) throw new Error("এই শব্দটি BS অন্য কাজে ব্যবহার করে");
  const isChat = CHAT_QUESTIONS.some((c) => c.key === q.key);
  const plain = isChat && !norm.includes(" ") ? parseYesNo(word) : "unclear";
  if ((plain === "yes" && ["no", "decline", "refuse"].includes(String(meaning.value))) || (plain === "no" && ["yes", "interested"].includes(String(meaning.value)))) {
    throw new Error(`BS এই লেখাটি আগে থেকেই বোঝে: ${plain === "yes" ? "হ্যাঁ" : "না"}`);
  }

  const words = await loadAnswerWords();
  const others = (words[q.key] ?? []).filter((w) => normalizeWord(w.word) !== norm);
  await setSetting("answer_words", { ...words, [q.key]: [...others, { word, value: meaning.value }] });

  const rows = await db().select().from(attempts).where(and(eq(attempts.questionKey, q.key), eq(attempts.status, "skipped")));
  // A permission is only ever given by its owner: the word counts from their next reply, and this item leaves the list.
  if (isChat && q.key !== WHATSAPP_KEY) {
    if (args.attemptId) await dismissUnclear(args.attemptId);
    return 0;
  }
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
