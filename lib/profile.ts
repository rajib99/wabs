import { and, asc, eq } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { normalizeDistrict, normalizeLocation } from "@/lib/matching/districts";
import { toAsciiDigits } from "@/lib/text";
import { loadAnswerWords, loadAttempts, markAnswered, markSkipped, wordValue } from "@/lib/unclear";
import { getSetting } from "@/lib/settings";

export type Question = typeof schema.questions.$inferSelect;
export type Answer = typeof schema.profileAnswers.$inferSelect;
type Option = { value: string; label: string };

export const CONFIDENT = 0.8;

/** Which marital status the partner may have: previously_married, never_married or both. A hard matching filter. */
export const MARITAL_WISH_KEY = "preferred_marital_status";

/** A key counts as answered when confident, or when a low-confidence answer has already been confirmed once. */
export const isSettled = (a: Pick<Answer, "confidence" | "confirmAskedAt"> | undefined) =>
  !!a && (a.confidence >= CONFIDENT || a.confirmAskedAt != null);

type Rule = { field: string; op?: "eq" | "neq" | "in" | "exists"; value?: unknown };
type Condition = Rule | { all: Rule[] } | { any: Rule[] } | null | undefined;

/** Evaluates a question's ask_condition, e.g. {"field":"gender","op":"eq","value":"female"}. */
export function conditionMet(condition: unknown, answers: Record<string, unknown>): boolean {
  const c = condition as Condition;
  if (!c) return true;
  if ("all" in c) return c.all.every((r) => conditionMet(r, answers));
  if ("any" in c) return c.any.some((r) => conditionMet(r, answers));
  const have = answers[c.field];
  switch (c.op ?? "eq") {
    case "exists": return have != null;
    case "neq": return have != null && have !== c.value;
    case "in": return Array.isArray(c.value) && c.value.includes(have);
    default: return have === c.value;
  }
}

export const loadQuestions = () =>
  db().select().from(schema.questions).where(eq(schema.questions.active, true)).orderBy(asc(schema.questions.order));

export const loadAnswers = (phone: string) =>
  db().select().from(schema.profileAnswers).where(eq(schema.profileAnswers.phone, phone));

export const answersToValues = (rows: Pick<Answer, "questionKey" | "value">[]) =>
  Object.fromEntries(rows.map((r) => [r.questionKey, r.value]));

/** Pure selection logic: unanswered active questions whose condition holds, in priority order. Skipped ones are never asked again. */
export function pendingQuestions(questions: Question[], answers: Answer[], skipped: ReadonlySet<string> = new Set()): Question[] {
  const byKey = new Map(answers.map((a) => [a.questionKey, a]));
  const values = answersToValues(answers);
  const pending = questions.filter((q) => q.active && !skipped.has(q.key) && !isSettled(byKey.get(q.key)) && conditionMet(q.askCondition, values));
  // A profile reopened for the marital wish owes only that: optional questions they skipped earlier are not brought up again.
  const required = pending.filter((q) => q.required);
  return required.length === 1 && required[0]!.key === MARITAL_WISH_KEY ? required : pending;
}

/** What is still to be asked of this person, in order. */
export async function openQuestions(phone: string): Promise<Question[]> {
  const [questions, answers, { skipped }] = await Promise.all([loadQuestions(), loadAnswers(phone), loadAttempts(phone)]);
  return pendingQuestions(questions, answers, skipped);
}

export const getNextQuestion = async (phone: string): Promise<Question | null> => (await openQuestions(phone))[0] ?? null;

/** Drops the next question, and the one after it, as long as it was already asked max_question_asks times. Returns the dropped keys. */
export async function skipExhausted(phone: string): Promise<string[]> {
  const [max, { asks }] = await Promise.all([getSetting<number>("max_question_asks"), loadAttempts(phone)]);
  const dropped: string[] = [];
  for (let next = await getNextQuestion(phone); next && (asks.get(next.key) ?? 0) >= max && !dropped.includes(next.key); next = await getNextQuestion(phone)) {
    await markSkipped(phone, next.key);
    dropped.push(next.key);
  }
  return dropped;
}

export function isProfileComplete(questions: Question[], answers: Answer[], skipped?: ReadonlySet<string>): boolean {
  return pendingQuestions(questions, answers, skipped).every((q) => !q.required);
}

function matchOption(options: Option[], input: unknown): string | null {
  const v = String(input).trim().toLowerCase();
  return options.find((o) => o.value.toLowerCase() === v || o.label.toLowerCase() === v)?.value ?? null;
}

function parseHeightCm(input: unknown): number | null {
  const s = toAsciiDigits(String(input));
  const m = s.match(/(\d)\s*(?:ফুট|feet|ft|'|’)\s*(\d{1,2})?/i);
  if (m) return Math.round(Number(m[1]) * 30.48 + Number(m[2] ?? 0) * 2.54);
  const n = Number(s.replace(/[^\d.]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseRange(input: unknown): { min: number; max: number } | null {
  let nums: number[] = [];
  if (Array.isArray(input)) nums = input.map(Number);
  else if (input && typeof input === "object") {
    const o = input as { min?: unknown; max?: unknown };
    nums = [Number(o.min), Number(o.max)];
  } else nums = (toAsciiDigits(String(input)).match(/\d+/g) ?? []).map(Number);
  if (nums.length !== 2 || nums.some((n) => !Number.isFinite(n))) return null;
  const [a, b] = nums as [number, number];
  return { min: Math.min(a, b), max: Math.max(a, b) };
}

export type Validated = { ok: true; value: unknown } | { ok: false; error: string };

/** Normalizes an answer to its canonical form. Whatever the LLM sends, this decides what gets stored. */
export function validateAnswer(q: Pick<Question, "key" | "fieldType" | "options">, input: unknown): Validated {
  const fail = (error: string): Validated => ({ ok: false, error });
  switch (q.fieldType) {
    case "text": {
      const v = String(input ?? "").trim();
      return v && v.length <= 500 ? { ok: true, value: v } : fail("text must be 1-500 characters");
    }
    case "number": {
      const o = (q.options ?? {}) as { min?: number; max?: number; unit?: string };
      const n = o.unit === "cm" ? parseHeightCm(input) : Number(toAsciiDigits(String(input)).replace(/[^\d.]/g, ""));
      if (n == null || !Number.isFinite(n) || String(input ?? "").trim() === "") return fail("not a number");
      if ((o.min != null && n < o.min) || (o.max != null && n > o.max)) return fail(`must be between ${o.min} and ${o.max}`);
      return { ok: true, value: n };
    }
    case "select": {
      const v = matchOption((q.options ?? []) as Option[], input);
      return v ? { ok: true, value: v } : fail(`must be one of: ${((q.options ?? []) as Option[]).map((o) => o.value).join(", ")}`);
    }
    case "multiselect": {
      const list = (Array.isArray(input) ? input : [input]).map((i) => matchOption((q.options ?? []) as Option[], i));
      if (!list.length || list.some((v) => !v)) return fail(`each value must be one of: ${((q.options ?? []) as Option[]).map((o) => o.value).join(", ")}`);
      return { ok: true, value: [...new Set(list)] };
    }
    case "range": {
      const r = parseRange(input);
      return r ? { ok: true, value: r } : fail("must be a {min,max} range");
    }
    case "district": {
      const v = normalizeDistrict(String(input));
      return v ? { ok: true, value: v } : fail("unknown Bangladesh district");
    }
    case "location_list": {
      const list = (Array.isArray(input) ? input : [input]).map((i) => normalizeLocation(String(i)));
      if (!list.length || list.some((v) => !v)) return fail("must be district names, divisions (div:dhaka) or any");
      return { ok: true, value: [...new Set(list)] };
    }
    default:
      return fail(`unsupported field type ${q.fieldType}`);
  }
}

export type SaveResult =
  | { ok: true; stored: boolean; profileChanged: boolean; profileCompleted: boolean; profileComplete: boolean }
  | { ok: false; error: string };

export async function saveAnswer(args: {
  phone: string; questionKey: string; value: unknown; source: "asked" | "volunteered" | "inferred"; confidence: number; messageId?: string;
  /** The person answered this very question: their own words are the answer to a free-text one, however vague. */
  directReply?: boolean;
  /** Saved by an admin, not in the conversation: a follow-up question it opens must not take a finished profile out of matching. */
  keepCompletion?: boolean;
}): Promise<SaveResult> {
  const d = db();
  const [question] = await d.select().from(schema.questions)
    .where(and(eq(schema.questions.key, args.questionKey), eq(schema.questions.active, true)));
  if (!question) return { ok: false, error: `unknown question_key ${args.questionKey}` };
  // Free text is kept as written; everywhere else the admin's similar words are understood first.
  const words = question.fieldType === "text" ? {} : await loadAnswerWords();
  const known = (v: unknown) => wordValue(words, question.key, v) ?? v;
  const parsed = validateAnswer(question, Array.isArray(args.value) ? args.value.flatMap(known) : known(args.value));
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const confidence = args.directReply && question.fieldType === "text" ? Math.max(args.confidence, CONFIDENT) : args.confidence;

  const [existing] = await d.select().from(schema.profileAnswers)
    .where(and(eq(schema.profileAnswers.phone, args.phone), eq(schema.profileAnswers.questionKey, args.questionKey)));
  // An inference never overwrites something the user said with more certainty.
  const weakerGuess = args.source === "inferred" && existing?.source !== "inferred" && (existing?.confidence ?? 0) >= confidence;
  // Nor does an uncertain reading replace a confident answer: that would reopen a question they already answered.
  const reopens = (existing?.confidence ?? 0) >= CONFIDENT && confidence < CONFIDENT;
  if (existing && (weakerGuess || reopens)) {
    return { ok: true, stored: false, profileChanged: false, ...(await refreshCompletion(args.phone)) };
  }
  const changed = !existing || JSON.stringify(existing.value) !== JSON.stringify(parsed.value);

  await d.insert(schema.profileAnswers).values({
    phone: args.phone, questionKey: args.questionKey, value: parsed.value, source: args.source,
    confidence, messageId: args.messageId,
  }).onConflictDoUpdate({
    target: [schema.profileAnswers.phone, schema.profileAnswers.questionKey],
    set: {
      // confirm_asked_at is kept: each answer is double-checked at most once, also when the check changed it.
      value: parsed.value, source: args.source, confidence, messageId: args.messageId, updatedAt: new Date(),
    },
  });

  // A changed wish replaces an earlier "no divorcees" style dealbreaker, which would otherwise keep filtering.
  if (args.questionKey === MARITAL_WISH_KEY && existing && changed) {
    await d.delete(schema.preferences).where(and(eq(schema.preferences.phone, args.phone), eq(schema.preferences.field, "marital_status")));
  }

  const mirror: Partial<typeof schema.users.$inferInsert> = {};
  if (args.questionKey === "name") mirror.name = parsed.value as string;
  if (args.questionKey === "gender") mirror.gender = parsed.value as string;
  if (args.questionKey === "created_by_relation") mirror.createdByRelation = parsed.value as string;
  if (Object.keys(mirror).length) await d.update(schema.users).set(mirror).where(eq(schema.users.phone, args.phone));

  if (confidence >= CONFIDENT) await markAnswered(args.phone, args.questionKey);
  if (args.keepCompletion) {
    const [u] = await d.select({ complete: schema.users.profileComplete }).from(schema.users).where(eq(schema.users.phone, args.phone));
    if (u?.complete) return { ok: true, stored: true, profileChanged: changed, profileCompleted: false, profileComplete: true };
  }
  const completion = await refreshCompletion(args.phone);
  return { ok: true, stored: true, profileChanged: changed, ...completion };
}

/**
 * People who finished before the marital status wish existed still owe that answer, and it decides whom they are
 * proposed to. Reopens such a profile so the question is asked; returns false when there is nothing to ask.
 */
export async function reopenForMaritalWish(phone: string): Promise<boolean> {
  const missing = (await openQuestions(phone)).some((q) => q.key === MARITAL_WISH_KEY && q.required);
  return missing && !(await refreshCompletion(phone)).profileComplete;
}

/** Re-evaluates completion. `profileCompleted` is true only on the transition to complete. */
export async function refreshCompletion(phone: string) {
  const d = db();
  const [questions, answers, { skipped }, [user]] = await Promise.all([
    loadQuestions(), loadAnswers(phone), loadAttempts(phone), d.select().from(schema.users).where(eq(schema.users.phone, phone)),
  ]);
  const profileComplete = isProfileComplete(questions, answers, skipped);
  if (profileComplete === user?.profileComplete) return { profileComplete, profileCompleted: false };
  await d.update(schema.users)
    .set({ profileComplete, profileCompletedAt: profileComplete ? new Date() : null, updatedAt: new Date() })
    .where(eq(schema.users.phone, phone));
  return { profileComplete, profileCompleted: profileComplete };
}

export const PREFERENCE_FIELDS = ["age", "education", "job_type", "religion", "marital_status", "district", "height_cm", "income_range"];

export async function savePreference(args: { phone: string; field: string; operator: string; value: unknown; isDealbreaker: boolean }) {
  if (!PREFERENCE_FIELDS.includes(args.field)) return { ok: false as const, error: `field must be one of ${PREFERENCE_FIELDS.join(", ")}` };
  const d = db();
  const [question] = await d.select().from(schema.questions).where(eq(schema.questions.key, args.field));
  if (!question) return { ok: false as const, error: `unknown field ${args.field}` };

  const numericOp = ["gte", "lte", "between"].includes(args.operator);
  if (numericOp !== (question.fieldType === "number")) {
    return { ok: false as const, error: `operator ${args.operator} does not fit field ${args.field}` };
  }
  let value: unknown;
  if (args.operator === "between") {
    const r = parseRange(args.value);
    if (!r) return { ok: false as const, error: "between needs [min, max]" };
    value = [r.min, r.max];
  } else if (numericOp) {
    const n = Number(toAsciiDigits(String(args.value)));
    if (!Number.isFinite(n)) return { ok: false as const, error: "value must be a number" };
    value = n;
  } else {
    const list = Array.isArray(args.value) ? args.value : [args.value];
    const normalized: unknown[] = [];
    for (const item of list) {
      const parsed = validateAnswer(question, item);
      if (!parsed.ok) return { ok: false as const, error: parsed.error };
      normalized.push(parsed.value);
    }
    value = args.operator === "eq" || args.operator === "neq" ? normalized[0] : normalized;
  }
  await d.insert(schema.preferences).values({ phone: args.phone, field: args.field, operator: args.operator, value, isDealbreaker: args.isDealbreaker })
    .onConflictDoUpdate({
      target: [schema.preferences.phone, schema.preferences.field],
      set: { operator: args.operator, value, isDealbreaker: args.isDealbreaker, updatedAt: new Date() },
    });
  return { ok: true as const };
}
