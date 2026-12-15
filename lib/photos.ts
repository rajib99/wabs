import { and, desc, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { audit } from "@/lib/audit";
import { sendToUser } from "@/lib/conversation/outbound";
import { db, schema } from "@/lib/db";
import { cardFields, getMatch, isClosed, isVisibleTo, otherParty } from "@/lib/matches";
import { getSetting, msg } from "@/lib/settings";
import { BANGLISH_YES, squeezeLatin } from "@/lib/safety";
import { getStorage } from "@/lib/storage";

const { photos, photoRequests, users } = schema;

/** Deterministic check: the LLM alone cannot release a photo, the user must have said yes in this message. */
export function isExplicitYes(text: string): boolean {
  const t = squeezeLatin(text);
  if (/(^|[\s,।])(না|নাহ|নয়|no|don'?t|na|nah|noi|nai|dibo na|debo na)([\s,।.!]|$)/.test(t)) return false;
  if (/(হ্যাঁ|হ্যা|জি|জ্বি|অনুমতি দিলাম|পাঠান|পাঠিয়ে দিন|রাজি|ঠিক আছে)/.test(t)) return true;
  // Banglish, as whole words so "ha" inside another word does not count.
  return new RegExp(String.raw`(^|[\s,।])(${BANGLISH_YES}|pathan|pathiye\s*din|pathao|onumoti\s*dilam|dilam)([\s,।.!]|$)`).test(t);
}

/**
 * The photo that may be shared: confirmed by its owner as theirs and not removed by an admin. No admin approval is
 * needed first (null = never reviewed); sharing still needs the owner's yes, per request or in advance.
 */
/**
 * A plain refusal to share any photo at all ("ছবি দেব না", "chobi dibo na", "no photo"), as opposed to "না" to the
 * question of who may see it. Only this stops the reminders.
 */
export function isPhotoRefusal(text: string): boolean {
  const t = squeezeLatin(text);
  const photo = String.raw`(?:ছবি|ছবিটা|ফটো|পিক|ছবি টবি|chobi|cobi|chbi|photo|foto|pic|picture|image|selfie)`;
  const refuse = String.raw`(?:দে(?:ব|বো)\s*না|দি(?:ব|বো)\s*না|দিতে\s*চাই\s*না|দিতে\s*চাইনা|পাঠা(?:ব|বো)\s*না|পাঠাতে\s*চাই\s*না|শেয়ার\s*করব\s*না|দিব না|দেওয়া\s*যাবে\s*না|দিচ্ছি\s*না|`
    + String.raw`d[ie]bo?\s*na|dite\s*cai\s*na|dite\s*chai\s*na|pathabo?\s*na|share\s*kor(?:bo|ob)?\s*na|won'?t\s*(?:share|send|give)|will\s*not\s*(?:share|send|give)|do\s*not\s*want|don'?t\s*want)`;
  return new RegExp(`${photo}[^.?!।]{0,30}?${refuse}`, "u").test(t)
    || new RegExp(`${refuse}[^.?!।]{0,20}?${photo}`, "u").test(t)
    || /(^|\s)no\s+(?:photo|pic|picture)s?(\s|$)/.test(t);
}

/** Any photo the person has sent that is not removed, confirmed as theirs or still waiting for them to say so. */
export async function hasAnyPhoto(phone: string): Promise<boolean> {
  const [p] = await db().select({ id: photos.id }).from(photos)
    .where(and(eq(photos.phone, phone), or(isNull(photos.approvedByAdmin), eq(photos.approvedByAdmin, true)))).limit(1);
  return !!p;
}

/** Finished onboarding, has no photo, and has not refused to share one: BS should ask again now and then. */
export async function needsPhotoReminder(user: typeof users.$inferSelect): Promise<boolean> {
  if (user.status !== "active" || !user.profileComplete || !user.photoStepDone || user.photoDeclined) return false;
  return !(await hasAnyPhoto(user.phone));
}

/** Missing photo, and the last reminder is older than the configured gap. */
export async function photoReminderDue(user: typeof users.$inferSelect): Promise<boolean> {
  const hours = await getSetting<number>("photo_reminder_hours");
  if (user.photoRemindedAt && Date.now() - user.photoRemindedAt.getTime() < hours * 3600_000) return false;
  return needsPhotoReminder(user);
}

/** Records that BS just asked for a photo, and returns the reminder text. */
export async function photoReminder(phone: string): Promise<string> {
  await db().update(users).set({ photoRemindedAt: new Date() }).where(eq(users.phone, phone));
  return msg("photo_reminder");
}

/** Who may see their photo, answered after onboarding. Like any photo release, a yes must be explicit in this message. */
export async function setPhotoConsent(phone: string, allow: boolean, userText: string) {
  if (allow && !isExplicitYes(userText)) return { ok: false as const, error: "explicit yes is required: ask them to answer yes or no" };
  await db().update(users).set({ photoShareConsent: allow, updatedAt: new Date() }).where(eq(users.phone, phone));
  return { ok: true as const, note: allow ? "Saved: proposals that ask may see their photo." : "Saved: they will be asked each time someone wants to see it." };
}

/** The person said plainly they will not share a photo: no more reminders. */
export async function declinePhoto(phone: string) {
  await db().update(users).set({ photoDeclined: true, photoStepDone: true, updatedAt: new Date() }).where(eq(users.phone, phone));
  return { ok: true as const, note: await msg("photo_declined_ack") };
}

export const approvedPhoto = async (phone: string) => {
  const [p] = await db().select().from(photos)
    .where(and(eq(photos.phone, phone), isNotNull(photos.ownerConfirmedAt), or(isNull(photos.approvedByAdmin), eq(photos.approvedByAdmin, true))))
    .orderBy(desc(photos.createdAt)).limit(1);
  return p;
};

/** One answer covers every photo still waiting for it: people send several at once and are asked only once. */
export async function confirmProfilePhoto(phone: string, isMine: boolean) {
  const d = db();
  const waiting = await d.select().from(photos).where(and(eq(photos.phone, phone), isNull(photos.ownerConfirmedAt)));
  if (!waiting.length) return { ok: false as const, error: "no photo awaiting confirmation" };
  if (isMine) {
    await d.update(photos).set({ ownerConfirmedAt: new Date() }).where(inArray(photos.id, waiting.map((p) => p.id)));
    // Sending a photo after all overrides an earlier "no photo".
    await d.update(users).set({ photoDeclined: false }).where(eq(users.phone, phone));
    // Sent after onboarding, with who-may-see-it never answered: that question comes now, after the photo.
    const [u] = await d.select({ consent: users.photoShareConsent, stepDone: users.photoStepDone }).from(users).where(eq(users.phone, phone));
    if (u?.stepDone && u.consent == null) {
      return { ok: true as const, consentNeeded: true, note: "Saved as their profile photo. The system adds the question of who may see it; do not ask it yourself." };
    }
    return { ok: true as const, note: "Saved as their profile photo." };
  }
  for (const photo of waiting) {
    await getStorage().delete(photo.r2Key);
    await d.delete(photos).where(eq(photos.id, photo.id));
  }
  return { ok: true as const, note: "Discarded." };
}

export async function requestPhoto(requester: string, matchId: string) {
  const d = db();
  const match = await getMatch(matchId);
  if (!match || !isVisibleTo(match, requester)) return { ok: false as const, error: "match not found" };
  if (isClosed(match.state)) return { ok: false as const, error: "match is closed" };

  const owner = otherParty(match, requester);
  const photo = await approvedPhoto(owner);
  // The owner said a clear yes at the end of onboarding: a proposal that asks may see the photo without asking again.
  const [ownerRow] = await d.select({ consent: users.photoShareConsent }).from(users).where(eq(users.phone, owner));
  const preApproved = !!photo && ownerRow?.consent === true;
  const [row] = await d.insert(photoRequests)
    .values({ matchId, requester, owner, status: !photo ? "no_photo" : preApproved ? "approved" : "pending", respondedAt: photo && !preApproved ? null : new Date() })
    .onConflictDoNothing().returning();
  if (!row) return { ok: true as const, note: "A photo request for this match was already made." };
  await audit(requester === match.userA ? "user_a" : "user_b", "photo.requested", "match", matchId);
  if (!photo) {
    // Someone wants to see it: the natural moment to ask the owner for a photo, unless they refused.
    const [o] = await d.select().from(users).where(eq(users.phone, owner));
    if (o && (await needsPhotoReminder(o))) {
      await sendToUser(owner, await photoReminder(owner), { dedupeKey: `photoremind-${row.id}` }).catch(() => undefined);
    }
    return { ok: true as const, note: await msg("photo_none") };
  }
  if (preApproved) {
    const file = await getStorage().get(photo.r2Key);
    await sendToUser(requester, await msg("photo_caption"), { image: file, mediaKey: photo.r2Key, dedupeKey: `photo-${row.id}` });
    await audit("system", "photo.shared", "photo_request", row.id, { by: "advance_consent" });
    return { ok: true as const, note: "Photo sent: the other party agreed in advance to share it with proposals." };
  }

  const fields = await cardFields(requester);
  await sendToUser(owner, await msg("photo_request_to_owner", { age: fields.age, district: fields.district }), {
    dedupeKey: `photoreq-${row.id}`, template: "match_update",
  });
  return { ok: true as const, note: await msg("photo_request_sent") };
}

export async function respondToPhotoRequest(owner: string, requestId: string, allow: boolean, userText: string) {
  const d = db();
  const [req] = await d.select().from(photoRequests).where(and(eq(photoRequests.id, requestId), eq(photoRequests.owner, owner)));
  if (!req) return { ok: false as const, error: "request not found" };
  if (req.status !== "pending") return { ok: true as const, note: `Already answered: ${req.status}` };
  if (allow && !isExplicitYes(userText)) return { ok: false as const, error: "explicit yes is required: ask the owner to answer yes or no" };

  const match = await getMatch(req.matchId);
  if (!match || isClosed(match.state)) return { ok: false as const, error: "match is closed" };

  if (!allow) {
    await d.update(photoRequests).set({ status: "denied", respondedAt: new Date() }).where(eq(photoRequests.id, req.id));
    await sendToUser(req.requester, await msg("photo_denied"), { dedupeKey: `photodeny-${req.id}`, template: "match_update" });
    await audit("agent", "photo.denied", "photo_request", req.id);
    return { ok: true as const, note: "Recorded; the other party was told politely." };
  }
  const photo = await approvedPhoto(owner);
  if (!photo) {
    await d.update(photoRequests).set({ status: "no_photo", respondedAt: new Date() }).where(eq(photoRequests.id, req.id));
    return { ok: false as const, error: "owner has no approved photo" };
  }
  const file = await getStorage().get(photo.r2Key);
  await sendToUser(req.requester, await msg("photo_caption"), { image: file, mediaKey: photo.r2Key, dedupeKey: `photo-${req.id}` });
  await d.update(photoRequests).set({ status: "approved", respondedAt: new Date() }).where(eq(photoRequests.id, req.id));
  await audit("agent", "photo.shared", "photo_request", req.id);
  return { ok: true as const, note: "Photo sent to the other party." };
}
