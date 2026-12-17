import { and, asc, desc, eq, inArray, ne, type SQL, sql } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { OPEN_FOR_A } from "@/lib/matches";
import { toAsciiDigits } from "@/lib/text";

const { users, profileAnswers } = schema;

const onboarded = sql`(${users.profileComplete} AND ${users.contactPhone} IS NOT NULL AND ${users.contactHasWhatsapp} IS NOT NULL AND ${users.photoStepDone})`;
const isActive = sql`${users.status} = 'active' AND NOT ${users.blocked}`;

/** Where someone is, from first message to ready for matching. */
export const STAGES: Record<string, { label: string; where: SQL }> = {
  start: { label: "শুরু করেছেন, সম্মতি দেননি", where: sql`${users.status} IN ('new', 'awaiting_age', 'awaiting_consent', 'awaiting_phone') AND NOT ${users.blocked}` },
  profile: { label: "প্রোফাইল অসম্পূর্ণ", where: sql`${isActive} AND NOT ${users.profileComplete}` },
  contact: { label: "নম্বর, WhatsApp বা ছবির ধাপ বাকি", where: sql`${isActive} AND ${users.profileComplete} AND NOT ${onboarded}` },
  complete: { label: "সব সম্পূর্ণ", where: sql`${isActive} AND ${onboarded}` },
  unverified: { label: "নম্বর যাচাই হয়নি", where: sql`${isActive} AND ${users.contactPhone} IS NOT NULL AND NOT ${users.contactPhoneVerified}` },
  paused: { label: "নতুন প্রস্তাব বন্ধ (নম্বর পেয়েছেন)", where: sql`${isActive} AND ${users.matchingPaused}` },
  blocked: { label: "ব্লক করা", where: sql`${users.blocked} AND ${users.status} NOT IN ('ended_underage', 'deleted')` },
  declined: { label: "সম্মতি দেননি বলেছেন", where: sql`${users.status} = 'consent_declined'` },
  underage: { label: "১৮-এর কম", where: sql`${users.status} = 'ended_underage'` },
  deleted: { label: "মুছে ফেলা", where: sql`${users.status} = 'deleted'` },
};

const hasPhoto = sql`EXISTS (SELECT 1 FROM photos ph WHERE ph.phone = ${users.phone} AND ph.approved_by_admin IS NOT FALSE)`;
export const PHOTO: Record<string, { label: string; where: SQL }> = {
  yes: { label: "ছবি আছে", where: hasPhoto },
  no: { label: "ছবি নেই", where: sql`NOT ${hasPhoto}` },
};

const inMatch = (extra: SQL) => sql`EXISTS (SELECT 1 FROM matches mt WHERE (mt.user_a = ${users.phone} OR mt.user_b = ${users.phone}) AND ${extra})`;
const states = (list: readonly string[]) => sql`mt.state IN (${sql.join(list.map((s) => sql`${s}`), sql`, `)})`;
export const MATCH: Record<string, { label: string; where: SQL }> = {
  none: { label: "কখনো প্রস্তাব পাননি", where: sql`NOT ${inMatch(sql`true`)}` },
  open: { label: "প্রস্তাব চলছে", where: inMatch(states(OPEN_FOR_A)) },
  both: { label: "দুই পক্ষই আগ্রহী", where: inMatch(states(["both_interested"])) },
  released: { label: "নম্বর দেওয়া হয়েছে", where: inMatch(states(["contact_released"])) },
};

const paid = (status: string) => sql`EXISTS (SELECT 1 FROM payments pm WHERE pm.payer_phone = ${users.phone} AND pm.status = ${status})`;
export const PAYMENT: Record<string, { label: string; where: SQL }> = {
  pending: { label: "যাচাই বাকি", where: paid("pending") },
  verified: { label: "পেমেন্ট করেছেন", where: paid("verified") },
  rejected: { label: "বাতিল হয়েছে", where: paid("rejected") },
};

export const SEEN: Record<string, { label: string; where: SQL }> = {
  "1": { label: "গত ২৪ ঘণ্টায়", where: sql`${users.lastInboundAt} >= now() - interval '1 day'` },
  "7": { label: "গত ৭ দিনে", where: sql`${users.lastInboundAt} >= now() - interval '7 days'` },
  "30": { label: "গত ৩০ দিনে", where: sql`${users.lastInboundAt} >= now() - interval '30 days'` },
  old7: { label: "৭ দিনের বেশি চুপ", where: sql`${users.lastInboundAt} < now() - interval '7 days'` },
  old30: { label: "৩০ দিনের বেশি চুপ", where: sql`${users.lastInboundAt} < now() - interval '30 days'` },
};

export const SORTS: Record<string, { label: string; by: SQL }> = {
  new: { label: "নতুন আগে", by: desc(users.createdAt) },
  old: { label: "পুরোনো আগে", by: asc(users.createdAt) },
  seen: { label: "সম্প্রতি লিখেছেন আগে", by: sql`${users.lastInboundAt} DESC NULLS LAST` },
  name: { label: "নাম অনুযায়ী", by: sql`${users.name} ASC NULLS LAST` },
};

export const PAGE_SIZES = [25, 50, 100];
/** Profile answers with a fixed list of values that can be filtered on, besides the age. */
export const ANSWER_FILTERS = ["religion", "marital_status", "district", "education", "job_type"] as const;

export type Params = Record<string, string | string[] | undefined>;
export type UserFilters = Record<string, string>;
const KEYS = ["q", "stage", "gender", "age_min", "age_max", ...ANSWER_FILTERS, "photo", "match", "payment", "seen", "from", "to", "sort", "size", "page"];

/** Keeps only known filters that say something; anything else in the address is ignored. */
export function readFilters(params: Params): UserFilters {
  return Object.fromEntries(KEYS.flatMap((k) => {
    const v = [params[k]].flat()[0]?.trim().slice(0, 100);
    return v ? [[k, v]] : [];
  }));
}

/** The address of this list with some filters changed. Changing anything but the page starts again at page 1. */
export function usersHref(filters: UserFilters, change: UserFilters = {}): string {
  const next = { ...filters, ...change };
  if (!("page" in change)) delete next.page;
  const query = new URLSearchParams(Object.entries(next).filter(([k, v]) => v && !(k === "page" && v === "1"))).toString();
  return query ? `/admin/users?${query}` : "/admin/users";
}

function answerIs(key: string, test: SQL) {
  return sql`EXISTS (SELECT 1 FROM profile_answers pa WHERE pa.phone = ${users.phone} AND pa.question_key = ${key} AND ${test})`;
}

const wholeNumber = (v: string | undefined) => (v && /^\d{1,3}$/.test(toAsciiDigits(v)) ? Number(toAsciiDigits(v)) : null);
const isDay = (v: string | undefined): v is string => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);

function conditions(f: UserFilters): SQL[] {
  const out: SQL[] = [];
  const pick = (table: Record<string, { where: SQL }>, key: string | undefined) => { if (key && Object.hasOwn(table, key)) out.push(sql`(${table[key]!.where})`); };
  pick(STAGES, f.stage);
  // Erased people are empty rows kept for the records of others: only shown when asked for.
  if (f.stage !== "deleted") out.push(ne(users.status, "deleted"));
  pick(PHOTO, f.photo); pick(MATCH, f.match); pick(PAYMENT, f.payment); pick(SEEN, f.seen);
  if (f.gender === "male" || f.gender === "female") out.push(eq(users.gender, f.gender));
  for (const key of ANSWER_FILTERS) if (f[key]) out.push(answerIs(key, sql`pa.value #>> '{}' = ${f[key]}`));

  const [min, max] = [wholeNumber(f.age_min), wholeNumber(f.age_max)];
  if (min != null || max != null) {
    const age = sql`CASE WHEN jsonb_typeof(pa.value) = 'number' THEN (pa.value #>> '{}')::numeric END`;
    out.push(answerIs("age", sql`${age} BETWEEN ${min ?? 0} AND ${max ?? 999}`));
  }
  // Days as they are in Bangladesh.
  if (isDay(f.from)) out.push(sql`(${users.createdAt} AT TIME ZONE 'Asia/Dhaka')::date >= ${f.from}::date`);
  if (isDay(f.to)) out.push(sql`(${users.createdAt} AT TIME ZONE 'Asia/Dhaka')::date <= ${f.to}::date`);

  if (f.q) {
    const like = (v: string) => `%${v.replace(/[%_\\]/g, "\\$&")}%`;
    const ascii = toAsciiDigits(f.q);
    // "০১৭১১-২২ ৩৩৪৪" and "+880 1711..." find the number however it was typed.
    const number = /^[+\d\s()-]+$/.test(ascii) ? ascii.replace(/[^\d]/g, "") : "";
    const plain = number || ascii;
    out.push(sql`(${users.name} ILIKE ${like(f.q)} OR ${users.phone} ILIKE ${like(plain)} OR ${users.contactPhone} ILIKE ${like(plain)})`);
  }
  return out;
}

export async function searchUsers(f: UserFilters) {
  const where = and(...conditions(f));
  const [{ total }] = (await db().select({ total: sql<number>`count(*)::int` }).from(users).where(where)) as [{ total: number }];
  const size = PAGE_SIZES.includes(Number(f.size)) ? Number(f.size) : PAGE_SIZES[0]!;
  const pages = Math.max(1, Math.ceil(total / size));
  // A page past the end (after a filter or an erase made the list shorter) shows the last one.
  const page = Math.min(pages, Math.max(1, /^\d{1,6}$/.test(f.page ?? "") ? Number(f.page) : 1));
  const sort = (Object.hasOwn(SORTS, f.sort ?? "") ? SORTS[f.sort!] : SORTS.new)!;
  // The phone breaks ties, so nobody is listed twice or skipped between pages.
  const rows = await db().select().from(users).where(where).orderBy(sort.by, asc(users.phone)).limit(size).offset((page - 1) * size);

  const answers = new Map<string, Record<string, unknown>>(rows.map((u) => [u.phone, {}]));
  if (rows.length) {
    const found = await db().select().from(profileAnswers).where(and(inArray(profileAnswers.phone, [...answers.keys()]), inArray(profileAnswers.questionKey, ["age", "district"])));
    for (const a of found) answers.get(a.phone)![a.questionKey] = a.value;
  }
  return { rows: rows.map((u) => ({ ...u, age: answers.get(u.phone)!.age, district: answers.get(u.phone)!.district })), total, page, pages, size };
}
