import { and, eq } from "drizzle-orm";
import { audit } from "@/lib/audit";
import { getChannel } from "@/lib/channel";
import { db, schema } from "@/lib/db";
import { meetsMinimumAge } from "@/lib/matching/find";
import { answersToValues, loadAnswers } from "@/lib/profile";
import { hasAnyPhoto } from "@/lib/photos";
import { getSetting, msg } from "@/lib/settings";

export type ContactStep = "number" | "whatsapp" | "photo" | null;

type StepFields = { profileComplete: boolean; contactPhone: string | null; contactHasWhatsapp: boolean | null; photoStepDone: boolean };

/**
 * The last onboarding steps, after every profile question: the contact number, whether it has WhatsApp,
 * then photos and whether a proposal may see them. Derived from the user row, so there is no extra state to drift.
 */
export function pendingContactStep(u: StepFields | undefined): ContactStep {
  if (!u?.profileComplete) return null;
  if (!u.contactPhone) return "number";
  if (u.contactHasWhatsapp == null) return "whatsapp";
  return u.photoStepDone ? null : "photo";
}

/** +8801712345678 → 01712345678, the way people write their own number. */
export const localPhone = (e164: string) => (e164.startsWith("+880") ? e164.slice(3) : e164);

/**
 * The question for a pending step. The number question goes out with the channel's share button. At the photo
 * step, someone who already sent a photo is asked only who may see it; everyone else is asked for photos too.
 */
export async function contactQuestion(step: Exclude<ContactStep, null>, user: { phone: string; contactPhone: string | null }) {
  if (step === "number") return msg("phone_request");
  if (step === "photo") return msg((await hasAnyPhoto(user.phone)) ? "photo_consent_only" : "photo_step_request");
  return msg("whatsapp_question", { phone: localPhone(user.contactPhone ?? "") });
}

/** Notes that belong to the end of onboarding: the 24-hour rule hint and the legal marriage age. */
export async function completionNotes(phone: string): Promise<string[]> {
  const notes: string[] = [];
  if (getChannel().enforcesServiceWindow) notes.push(await msg("check_in_hint"));
  const [user] = await db().select().from(schema.users).where(eq(schema.users.phone, phone));
  const answers = answersToValues(await loadAnswers(phone));
  if (answers.age != null && !meetsMinimumAge(user?.gender ?? null, answers, await getSetting("min_match_age"))) notes.push(await msg("below_legal_age"));
  return notes;
}

/**
 * With auto_approve_numbers on, approves the typed numbers still waiting in the admin inbox and returns whose they
 * are, so matching can start. Only open inbox items count: a number an admin un-verified by hand stays that way.
 */
export async function approveWaitingNumbers(): Promise<string[]> {
  if (!(await getSetting<boolean>("auto_approve_numbers"))) return [];
  const { escalations, users } = schema;
  const phones = await db().transaction(async (tx) => {
    const closed = await tx.update(escalations).set({ status: "resolved", resolvedBy: "system", resolvedAt: new Date() })
      .where(and(eq(escalations.kind, "verify_phone"), eq(escalations.status, "open"))).returning({ phone: escalations.phone });
    const unique = [...new Set(closed.map((e) => e.phone))];
    for (const phone of unique) await tx.update(users).set({ contactPhoneVerified: true, updatedAt: new Date() }).where(eq(users.phone, phone));
    return unique;
  });
  for (const phone of phones) await audit("system", "contact_phone.auto_approved", "user", phone);
  return phones;
}
