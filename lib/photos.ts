import { and, desc, eq, inArray, isNotNull, isNull, lte, ne, or } from "drizzle-orm";
import { audit } from "@/lib/audit";
import { getChannel } from "@/lib/channel";
import { inServiceWindow, sendToUser } from "@/lib/conversation/outbound";
import { db, schema } from "@/lib/db";
import { logger } from "@/lib/logger";
import { cardFields, getMatch, isClosed, isVisibleTo, type Match, otherParty } from "@/lib/matches";
import { getSetting, msg } from "@/lib/settings";
import { BANGLISH_YES, squeezeLatin } from "@/lib/safety";
import { getStorage } from "@/lib/storage";
import { toBengaliDigits } from "@/lib/text";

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
  await settlePhotoRequests(phone);
  return { ok: true as const, note: allow ? "Saved: proposals that ask may see their photo." : "Saved: they will be asked each time someone wants to see it." };
}

/** The person said plainly they will not share a photo: no more reminders. */
export async function declinePhoto(phone: string) {
  await db().update(users).set({ photoDeclined: true, photoStepDone: true, updatedAt: new Date() }).where(eq(users.phone, phone));
  return { ok: true as const, note: await msg("photo_declined_ack") };
}

/** Confirmed by its owner as theirs, and not removed by an admin. */
const sharable = (phone: string) =>
  and(eq(photos.phone, phone), isNotNull(photos.ownerConfirmedAt), or(isNull(photos.approvedByAdmin), eq(photos.approvedByAdmin, true)));

export const approvedPhoto = async (phone: string) => {
  const [p] = await db().select().from(photos)
    .where(sharable(phone))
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
    await settlePhotoRequests(phone);
    return { ok: true as const, note: "Saved as their profile photo." };
  }
  for (const photo of waiting) {
    await getStorage().delete(photo.r2Key);
    await d.delete(photos).where(eq(photos.id, photo.id));
  }
  return { ok: true as const, note: "Discarded." };
}

type PhotoRequest = typeof photoRequests.$inferSelect;

/** Every photo that may go out for an approved request, newest first. */
async function shareablePhotos(req: PhotoRequest) {
  const [owner] = await db().select({ consent: users.photoShareConsent }).from(users).where(eq(users.phone, req.owner));
  // Asked each time: their yes covered the photos they had then, not ones added later.
  const until = owner?.consent === true ? undefined : (req.respondedAt ?? undefined);
  return db().select().from(photos).where(and(sharable(req.owner), until ? lte(photos.createdAt, until) : undefined)).orderBy(desc(photos.createdAt));
}

/**
 * Sends the next photos of an approved request, at most photos_per_batch at a time and each one once, then says how
 * many are left. Permission and delivery are separate: when the person cannot be messaged now (outside the 24-hour
 * window, or the channel is down), the request stays approved and the photos go out when they next write
 * (deliverWaitingPhotos). `again`: they just asked, so a send that was refused earlier may be tried anew.
 */
async function deliverPhotos(req: PhotoRequest, opts: { again?: boolean } = {}): Promise<"sent" | "waiting" | "no_photo" | "all_shown"> {
  const d = db();
  const { messages } = schema;
  const all = await shareablePhotos(req);
  if (!all.length) return "no_photo";
  const rows = await d.select().from(messages).where(and(
    eq(messages.phone, req.requester), eq(messages.direction, "outbound"), inArray(messages.mediaKey, all.map((p) => p.r2Key)),
  ));
  const byKey = new Map(rows.map((r) => [r.mediaKey, r]));
  const left = all.filter((p) => {
    const status = byKey.get(p.r2Key)?.status;
    // The platform refused it: never retried unasked.
    return !status || status === "queued" || status === "skipped_window" || (status === "failed" && opts.again);
  });
  if (!left.length) return rows.some((r) => r.status === "failed") ? "waiting" : "all_shown";

  const [to] = await d.select({ lastInboundAt: users.lastInboundAt }).from(users).where(eq(users.phone, req.requester));
  if (getChannel().enforcesServiceWindow && !inServiceWindow(to?.lastInboundAt ?? null)) {
    // Only an alert can reach them now; the photos follow when they reply.
    await sendToUser(req.requester, await msg("photo_ready"), { dedupeKey: `photoready-${req.id}`, template: "match_update", deferOnFailure: true });
    return "waiting";
  }
  const batch = left.slice(0, await getSetting<number>("photos_per_batch"));
  const caption = await msg("photo_caption");
  let sent = 0;
  for (const photo of batch) {
    try {
      const image = await getStorage().get(photo.r2Key);
      const prev = byKey.get(photo.r2Key);
      if (prev) await d.update(messages).set({ status: "queued", type: "image", createdAt: new Date() }).where(eq(messages.id, prev.id));
      // One caption for the whole batch, with the first photo.
      const outcome = await sendToUser(req.requester, sent ? "" : caption, {
        image, mediaKey: photo.r2Key, dedupeKey: prev?.dedupeKey ?? `photo-${req.id}-${photo.id}`, deferOnFailure: true,
      });
      if (outcome === "sent" || outcome === "duplicate") sent++;
    } catch (err) {
      logger.error({ err, requestId: req.id, photoId: photo.id }, "an approved photo could not be sent");
    }
  }
  if (!sent) return "waiting";
  await audit("system", "photo.shared", "photo_request", req.id, { count: sent });
  const more = left.length - batch.length;
  if (more > 0) {
    await sendToUser(req.requester, await msg("photo_more_available", { count: toBengaliDigits(more) }), { dedupeKey: `photomore-${req.id}-${all.length}-${more}`, deferOnFailure: true });
  }
  return "sent";
}

/** Photos this person was given permission to see but never received any of. Called whenever they write. */
export async function deliverWaitingPhotos(phone: string) {
  const { matches, messages } = schema;
  const rows = await db().select({ req: photoRequests, state: matches.state }).from(photoRequests)
    .innerJoin(matches, eq(matches.id, photoRequests.matchId))
    .where(and(eq(photoRequests.requester, phone), eq(photoRequests.status, "approved")));
  for (const { req, state } of rows) {
    if (isClosed(state)) continue;
    const tried = await db().select({ status: messages.status }).from(messages)
      .innerJoin(photos, eq(photos.r2Key, messages.mediaKey))
      .where(and(eq(messages.phone, phone), eq(messages.direction, "outbound"), eq(photos.phone, req.owner), ne(messages.status, "skipped_window"))).limit(1);
    if (!tried.length) await deliverPhotos(req);
  }
}

/**
 * The viewer just opened the details of a match: the other side's photos follow at once if their owner agreed in
 * advance. Without that nothing is sent; the viewer can ask for them and the owner is then asked. Never throws: the
 * details have been shown, and photos that could not be sent go out later.
 */
export async function sendPhotosWithDetails(match: Pick<Match, "id" | "userA" | "userB">, viewer: string): Promise<boolean> {
  try {
    const owner = otherParty(match, viewer);
    const [o] = await db().select({ consent: users.photoShareConsent }).from(users).where(eq(users.phone, owner));
    if (o?.consent !== true || !(await approvedPhoto(owner))) return false;
    await db().insert(photoRequests).values({ matchId: match.id, requester: viewer, owner, status: "approved", respondedAt: new Date() }).onConflictDoNothing();
    const [req] = await db().select().from(photoRequests).where(and(eq(photoRequests.matchId, match.id), eq(photoRequests.requester, viewer)));
    if (!req || req.status === "denied") return false;
    if (req.status !== "approved") await setRequest(req.id, "approved");
    return (await deliverPhotos(req)) === "sent";
  } catch (err) {
    logger.error({ err, matchId: match.id }, "photos could not be sent with the match details");
    return false;
  }
}

/** The question the owner of a photo gets when the other side wants to see it. */
export async function photoRequestText(req: Pick<PhotoRequest, "requester">): Promise<string> {
  const fields = await cardFields(req.requester);
  return msg("photo_request_to_owner", { age: fields.age, district: fields.district });
}

const askOwner = async (req: PhotoRequest) =>
  sendToUser(req.owner, await photoRequestText(req), { dedupeKey: `photoreq-${req.id}`, template: "match_update", deferOnFailure: true });

const setRequest = (id: string, status: string) =>
  db().update(photoRequests).set({ status, respondedAt: status === "pending" ? null : new Date() }).where(eq(photoRequests.id, id));

/**
 * The owner sent a photo, or said who may see it: requests made before that are answered now. With a general yes
 * they are all granted; otherwise the owner is asked about each one that had to wait for a photo.
 */
export async function settlePhotoRequests(owner: string) {
  if (!(await approvedPhoto(owner))) return;
  const [u] = await db().select({ consent: users.photoShareConsent }).from(users).where(eq(users.phone, owner));
  if (u?.consent == null) return; // that question comes first
  const rows = await db().select().from(photoRequests).where(and(eq(photoRequests.owner, owner), inArray(photoRequests.status, ["pending", "no_photo"])));
  for (const req of rows) {
    const match = await getMatch(req.matchId);
    if (!match || isClosed(match.state)) continue;
    if (u.consent) {
      await setRequest(req.id, "approved");
      await deliverPhotos(req);
    } else if (req.status === "no_photo") {
      await setRequest(req.id, "pending");
      await askOwner(req);
    }
  }
}

export type PhotoOutcome = "sent" | "waiting" | "asked" | "denied" | "no_photo" | "all_shown";

export async function requestPhoto(requester: string, matchId: string) {
  const d = db();
  const match = await getMatch(matchId);
  if (!match || !isVisibleTo(match, requester)) return { ok: false as const, error: "match not found" };
  if (isClosed(match.state)) return { ok: false as const, error: "match is closed" };
  const reply = (outcome: PhotoOutcome, note: string) => ({ ok: true as const, outcome, note });

  const owner = otherParty(match, requester);
  const [created] = await d.insert(photoRequests).values({ matchId, requester, owner, status: "no_photo" }).onConflictDoNothing().returning();
  const [req] = created ? [created] : await d.select().from(photoRequests).where(and(eq(photoRequests.matchId, matchId), eq(photoRequests.requester, requester)));
  if (!req) return { ok: false as const, error: "match not found" };
  if (created) await audit(requester === match.userA ? "user_a" : "user_b", "photo.requested", "match", matchId);
  if (req.status === "denied") return reply("denied", await msg("photo_denied"));

  const photo = await approvedPhoto(owner);
  if (!photo) {
    if (req.status === "pending") await setRequest(req.id, "no_photo");
    // Someone wants to see it: the natural moment to ask the owner for a photo, unless they refused.
    const [o] = await d.select().from(users).where(eq(users.phone, owner));
    if (o && created && (await needsPhotoReminder(o))) {
      await sendToUser(owner, await photoReminder(owner), { dedupeKey: `photoremind-${req.id}` }).catch(() => undefined);
    }
    return reply("no_photo", await msg("photo_none"));
  }
  // A clear yes at the end of onboarding: a proposal that asks may see the photo without asking the owner again.
  const [ownerRow] = await d.select({ consent: users.photoShareConsent }).from(users).where(eq(users.phone, owner));
  if (req.status === "approved" || ownerRow?.consent === true) {
    if (req.status !== "approved") await setRequest(req.id, "approved");
    const outcome = await deliverPhotos(req, { again: true });
    if (outcome === "all_shown") return reply(outcome, await msg("photo_all_shown"));
    return outcome === "sent"
      ? reply("sent", "The other party agreed to share their photos and the system has just sent them, and said so if there are more. Do not repeat it.")
      : reply("waiting", "The other party agreed to share the photo but it could not be sent just now. Say so in one short line; the system tries again.");
  }
  if (req.status !== "pending") await setRequest(req.id, "pending");
  await askOwner(req);
  return reply("asked", await msg("photo_request_sent"));
}

export async function respondToPhotoRequest(owner: string, requestId: string, allow: boolean, userText: string) {
  const d = db();
  const reply = (outcome: PhotoOutcome, note: string) => ({ ok: true as const, outcome, note });
  const [req] = await d.select().from(photoRequests).where(and(eq(photoRequests.id, requestId), eq(photoRequests.owner, owner)));
  if (!req) return { ok: false as const, error: "request not found" };
  if (req.status === "denied" || req.status === "no_photo") return reply(req.status, `Already answered: ${req.status}`);
  if (req.status === "pending" && allow && !isExplicitYes(userText)) return { ok: false as const, error: "explicit yes is required: ask the owner to answer yes or no" };

  const match = await getMatch(req.matchId);
  if (!match || isClosed(match.state)) return { ok: false as const, error: "match is closed" };

  if (req.status === "pending" && !allow) {
    await setRequest(req.id, "denied");
    await sendToUser(req.requester, await msg("photo_denied"), { dedupeKey: `photodeny-${req.id}`, template: "match_update", deferOnFailure: true });
    await audit("agent", "photo.denied", "photo_request", req.id);
    return reply("denied", "Recorded; the other party was told politely.");
  }
  if (req.status === "pending") {
    if (!(await approvedPhoto(owner))) {
      await setRequest(req.id, "no_photo");
      return { ok: false as const, error: "owner has no approved photo" };
    }
    await setRequest(req.id, "approved");
  }
  const outcome = await deliverPhotos(req);
  return outcome === "sent" || outcome === "all_shown"
    ? reply("sent", "Photos sent to the other party.")
    : reply("waiting", "Permission recorded. The other party gets the photo when they are next here; do not say it was already sent.");
}

/** "ছবি", "chobi dekhte chai", "show photo": nothing but a request to see the other side's photo. */
export function isPhotoAsk(text: string): boolean {
  const t = squeezeLatin(text).replace(/[!.,?।"'“”]+/g, " ").replace(/\s+/g, " ").trim();
  const photo = String.raw`(?:ছবি|ছবিটা|ছবিটি|ছবিগুলো|সব ছবি|ফটো|chobi|chobita|cobi|photo|foto|pic|picture)s?`;
  const before = String.raw`(?:(?:ওনার|উনার|তার|তাঁর|পাত্রীর|পাত্রের|onar|unar|tar|patrir|patrer|show|se|the|his|her|me|ami|আমি|আরও|আরো|aro|arw|more) )*`;
  const after = String.raw`(?: (?:দেখতে|দেখান|দেখাও|দেখাবেন|দেখব|দিন|দেন|চাই|dekhte|dekhan|dekhao|dekhaben|dekhbo|din|den|cai|chai|please|plz|pls))*`;
  return new RegExp(`^${before}${photo}${after}$`, "u").test(t);
}
