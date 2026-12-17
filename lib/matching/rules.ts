import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { getSetting, setSetting } from "@/lib/settings";
import { type Answers, type FieldRule, meetsThreshold, passesMustRules, scorePair, YOUNGER_GROOM_KEY } from "./score";

type Question = typeof schema.questions.$inferSelect;
export type StoredRule = FieldRule & { id: string };
export type RuleEdit = {
  must: boolean; weight: number; missingOk: boolean; off?: boolean; unlessAgreed?: boolean;
  tolerance?: number | null; min?: number | null; max?: number | null; side?: "any" | "male" | "female";
};

const LABELS: Record<string, string> = {
  age: "বয়স", gender: "লিঙ্গ", religion: "ধর্ম", marital_status: "বৈবাহিক অবস্থা", district: "জেলা", education: "শিক্ষা", job_type: "চাকরির ধরন",
  income_range: "মাসিক আয়", height_cm: "উচ্চতা (সেমি)", skin_color: "গায়ের রং", beauty_rating: "সৌন্দর্যের নম্বর", preferred_age_range: "পছন্দের বয়স",
  preferred_education: "পছন্দের শিক্ষা", preferred_job_type: "পছন্দের চাকরি", preferred_location: "পছন্দের এলাকা", preferred_looks: "পছন্দের চেহারা",
  preferred_marital_status: "পছন্দের বৈবাহিক অবস্থা",
};
const loadBank = () => db().select().from(schema.questions).orderBy(asc(schema.questions.order));
const optionsOf = (q: Question | undefined) => (Array.isArray(q?.options) ? q.options : []) as { value: string; label: string }[];
const labelOf = (bank: Question[], key: string) => LABELS[key] ?? bank.find((q) => q.key === key)?.bengaliText ?? key;

/** As stored, for the admin page. Rules from before they had ids get one from what they compare. */
export async function storedRules(): Promise<StoredRule[]> {
  return (await getSetting<FieldRule[]>("match_weights")).map((r) => ({ ...r, id: r.id ?? `${r.rule}-${r.field}` }));
}

/** The rules in force. One that compares a question that was deleted is left out: it would count against everyone. */
export async function loadRules(): Promise<StoredRule[]> {
  const [rules, bank] = await Promise.all([storedRules(), loadBank()]);
  const byKey = new Map(bank.map((q) => [q.key, q]));
  return rules.filter((r) => !r.off && byKey.has(r.field) && (!r.preference || byKey.has(r.preference))).map((r) => {
    const q = byKey.get(r.field)!;
    return r.rule === "gap" && q.fieldType === "select" ? { ...r, order: optionsOf(q).map((o) => o.value).filter((v) => v !== "other" && v !== "any") } : r;
  });
}

export type RuleKind = "exact" | "wish" | "gap" | "exclude";
export type RuleChoice = { id: string; kind: RuleKind; label: string; make: Pick<FieldRule, "rule" | "field" | "preference" | "value"> };

/** Every rule that makes sense with the current question bank, so a new one can never compare things that do not fit together. */
export function ruleChoices(bank: Question[]): RuleChoice[] {
  const active = bank.filter((q) => q.active);
  const name = (key: string) => labelOf(bank, key);
  const choice = (kind: RuleKind, label: string, make: RuleChoice["make"]): RuleChoice => ({ id: [make.rule, make.field, make.preference ?? make.value ?? ""].join("|"), kind, label, make });
  const out: RuleChoice[] = [];
  // A wish question asks about the partner: it is compared with an answer, never treated as one.
  const own = active.filter((q) => !q.key.startsWith("preferred_") && q.key !== "gender" && q.key !== YOUNGER_GROOM_KEY);
  for (const q of own) {
    if (["select", "number", "district"].includes(q.fieldType)) out.push(choice("exact", name(q.key), { rule: "exact", field: q.key }));
    if (["select", "number"].includes(q.fieldType)) out.push(choice("gap", name(q.key), { rule: "gap", field: q.key }));
    if (q.fieldType === "select") for (const o of optionsOf(q)) out.push(choice("exclude", `${name(q.key)}: ${o.label}`, { rule: "exclude", field: q.key, value: o.value }));
  }
  for (const wish of active) {
    const pair = (rule: FieldRule["rule"], q: Question) => out.push(choice("wish", `${name(wish.key)} → ${name(q.key)}`, { rule, field: q.key, preference: wish.key }));
    for (const q of own) {
      if (wish.fieldType === "range" && q.fieldType === "number") pair("range", q);
      if (wish.fieldType === "location_list" && q.fieldType === "district") pair("district_distance", q);
      if (wish.fieldType === "multiselect" && q.fieldType === "select") {
        const values = new Set(optionsOf(wish).map((o) => o.value));
        if (optionsOf(q).length && optionsOf(q).every((o) => values.has(o.value))) pair("list_overlap", q);
      }
    }
  }
  return out;
}

const SIDE = { any: "যে কেউ", male: "পাত্র", female: "পাত্রী" };
export function describeRule(r: FieldRule, bank: Question[]): string {
  const field = labelOf(bank, r.field);
  const limits = [r.min != null ? `কমপক্ষে ${r.min}` : "", r.max != null ? `সর্বোচ্চ ${r.max}` : ""].filter(Boolean).join(", ");
  switch (r.rule) {
    case "exact": return `${field}: দুজনের একই`;
    case "gap": return `${field}: পাত্রেরটি পাত্রীর চেয়ে বেশি (${limits})${r.unlessAgreed ? ", গ্রাহক নিজে অন্যরকম বললে ছাড়" : ""}`;
    case "exclude": return `${SIDE[r.side ?? "any"]} বাদ: ${field} = ${optionsOf(bank.find((q) => q.key === r.field)).find((o) => o.value === r.value)?.label ?? r.value}`;
    default: return `${field}: অন্যজনের পছন্দের সঙ্গে মেলে`;
  }
}

/** Applies the edited values, keeping only the ones this kind of rule uses. */
function withEdit(r: StoredRule, e: RuleEdit): StoredRule {
  if (![e.weight, e.tolerance ?? 0, e.min ?? 0, e.max ?? 0].every(Number.isFinite) || e.weight < 0 || e.weight > 1000 || (e.tolerance ?? 0) < 0) throw new Error("সংখ্যাগুলো ঠিক নয়");
  const must = r.rule === "exclude" || e.must;
  if (!must && !e.off && e.weight === 0) throw new Error("পয়েন্ট ০-এর বেশি দিন, অথবা নিয়মটি বন্ধ করুন");
  const { min, max, tolerance, side, order: _order, ...base } = r;
  const next: StoredRule = { ...base, must, weight: e.weight, off: !!e.off, missingOk: e.missingOk };
  if (r.rule === "range") next.tolerance = e.tolerance ?? 0;
  if (r.rule === "exclude") next.side = e.side ?? side ?? "any";
  if (r.rule === "gap") {
    if (e.min == null && e.max == null) throw new Error("পার্থক্যের কমপক্ষে বা সর্বোচ্চ, অন্তত একটি দিন");
    if (e.min != null && e.max != null && e.min > e.max) throw new Error("কমপক্ষে সংখ্যাটি সর্বোচ্চের চেয়ে বড় হতে পারে না");
    Object.assign(next, { min: e.min ?? null, max: e.max ?? null });
    if (r.field === "age") next.unlessAgreed = e.unlessAgreed ?? true;
  }
  return next;
}

async function save(rules: StoredRule[]) {
  // With no points to earn every pair scores 0 and matching would stop without a word.
  if (!rules.some((r) => !r.must && !r.off && r.weight > 0)) throw new Error("অন্তত একটি পয়েন্টের নিয়ম চালু থাকতে হবে, নইলে কেউ প্রস্তাব পাবে না");
  await setSetting("match_weights", rules);
}

export async function addRule(choiceId: string, edit: RuleEdit): Promise<StoredRule> {
  const choice = ruleChoices(await loadBank()).find((c) => c.id === choiceId);
  if (!choice) throw new Error("কী মেলানো হবে তা বেছে নিন");
  const rules = await storedRules();
  const rule = withEdit({ ...choice.make, id: randomUUID(), weight: 0 }, edit);
  const same = (r: StoredRule) => r.rule === rule.rule && r.field === rule.field && r.preference === rule.preference && r.value === rule.value && !!r.must === !!rule.must && (r.side ?? "any") === (rule.side ?? "any");
  if (rules.some(same)) throw new Error("এই নিয়মটি আগে থেকেই আছে, সেটি বদলান");
  await save([...rules, rule]);
  return rule;
}

export async function updateRule(id: string, edit: RuleEdit): Promise<StoredRule> {
  const rules = await storedRules();
  const old = rules.find((r) => r.id === id);
  if (!old) throw new Error("নিয়মটি আর নেই");
  const rule = withEdit(old, edit);
  await save(rules.map((r) => (r.id === id ? rule : r)));
  return rule;
}

export async function deleteRule(id: string): Promise<StoredRule> {
  const rules = await storedRules();
  const old = rules.find((r) => r.id === id);
  if (!old) throw new Error("নিয়মটি আর নেই");
  await save(rules.filter((r) => r.id !== id));
  return old;
}

/** At most this many of the newest finished profiles per side are looked at for the effect counts. */
const SAMPLE = 200;

/** What the rules do to the people here now: pairs looked at, how many each must-rule stops, how many reach the score. */
export async function rulesEffect() {
  const { users, profileAnswers } = schema;
  const side = async (gender: string) => (await db().select({ phone: users.phone }).from(users)
    .where(and(eq(users.gender, gender), eq(users.status, "active"), eq(users.profileComplete, true), eq(users.blocked, false)))
    .orderBy(desc(users.profileCompletedAt)).limit(SAMPLE)).map((u) => u.phone);
  const [men, women, rules, threshold] = [await side("male"), await side("female"), await loadRules(), await getSetting<number>("match_threshold")];
  const answers = new Map<string, Answers>([...men, ...women].map((p) => [p, {}]));
  if (answers.size) {
    for (const r of await db().select().from(profileAnswers).where(inArray(profileAnswers.phone, [...answers.keys()]))) answers.get(r.phone)![r.questionKey] = r.value;
  }
  const must = rules.filter((r) => r.must);
  const stopped = new Map<string, number>(must.map((r) => [r.id, 0]));
  let passed = 0;
  for (const m of men) for (const w of women) {
    const [a, b] = [answers.get(m)!, answers.get(w)!];
    let ok = true;
    for (const r of must) if (!passesMustRules([r], a, b)) { ok = false; stopped.set(r.id, stopped.get(r.id)! + 1); }
    if (ok && meetsThreshold(scorePair(rules, a, b).score, threshold)) passed++;
  }
  return { pairs: men.length * women.length, stopped, passed };
}
