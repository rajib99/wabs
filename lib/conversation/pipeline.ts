import { and, desc, eq, gt, isNull, ne, notInArray, or, notLike } from "drizzle-orm";
import { inngest } from "@/inngest/client";
import { VOICE_NOTICE_KEY } from "@/lib/conversation/context";
import { getEmbedder, getTranscriber, type Transcription } from "@/lib/ai";
import { isPermanentTranscribeError } from "@/lib/ai/transcriber";
import { getChannel, MediaTooLargeError } from "@/lib/channel";
import { isConfigError } from "@/lib/env";
import { db, schema } from "@/lib/db";
import { logger } from "@/lib/logger";
import { offerText, questionsFor, stepFor, visibleMatches } from "@/lib/matches";
import { endUnderage, eraseUser, isGreeting, isRateLimited, isStopCommand, parseAgeGate, parseYesNo, scrubMessages, sendStopConfirmation } from "@/lib/safety";
import { getNextQuestion, refreshCompletion, reopenForMaritalWish, skipExhausted } from "@/lib/profile";
import { markSkipped, PHOTO_CONSENT_KEY, PHOTO_SEND_KEY, recordAsk, recordUnclearReply, WHATSAPP_KEY } from "@/lib/unclear";
import { meantText } from "@/lib/chat-questions";
import { getSetting, msg } from "@/lib/settings";
import {
  approvedPhoto, declinePhoto, deliverWaitingPhotos, hasAnyPhoto, isExplicitYes, isPhotoAsk, isPhotoRefusal, photoReminder, photoReminderDue, photoRequestText, requestPhoto,
  respondToPhotoRequest, setPhotoConsent, settlePhotoRequests,
} from "@/lib/photos";
import { optimizeImage } from "@/lib/image";
import { getStorage } from "@/lib/storage";
import { normalizeWalletNumber, toAsciiDigits } from "@/lib/text";
import { completionNotes, contactQuestion, pendingContactStep } from "./contact";
import { interpretGateReply } from "./interpret";
import { askForNotifications } from "./notify";
import { sendToUser } from "./outbound";
import { matchStatus } from "./status";

const { users, messages } = schema;

export type NextAction = "agent" | "voice" | "image" | "document" | "done";

export async function markProcessed(messageId: string) {
  await db().update(messages).set({ processedAt: new Date() }).where(eq(messages.id, messageId));
}

export const messageText = (m: { rawText: string | null; transcript: string | null }) => m.transcript ?? m.rawText ?? "";

/** Deterministic gate before any AI work: STOP, blocks, rate limits, 18+ check and consent. */
export async function preflight(messageId: string): Promise<NextAction> {
  const d = db();
  const [row] = await d.select().from(messages).where(eq(messages.id, messageId));
  if (!row || row.processedAt) return "done";
  let m = row;
  const [user] = await d.select().from(users).where(eq(users.phone, m.phone));
  if (!user) return "done";
  const phone = m.phone;
  let text = m.type === "text" ? (m.rawText ?? "") : "";
  const gateKey = `gate-${messageId}`;
  const done = async (): Promise<NextAction> => { await markProcessed(messageId); return "done"; };

  const voiceNotSupported = async () => {
    const notice = await msg("voice_not_supported");
    if (!(await justSaid(phone, notice))) await sendToUser(phone, notice, { dedupeKey: `${VOICE_NOTICE_KEY}${messageId}`, deferOnFailure: true });
    return done();
  };
  const yesNo = async () => ({ choices: await getSetting<string[]>("yes_no_choices") });

  if (text && isStopCommand(text)) {
    await eraseUser(phone);
    await sendStopConfirmation(phone);
    return "done"; // the message row itself is gone
  }
  if (user.status === "ended_underage") {
    await d.delete(messages).where(eq(messages.phone, phone));
    return "done";
  }
  if (user.blocked) return done();
  // Left unprocessed on purpose: resuming the bot answers it. Pre-consent text is scrubbed when that happens.
  if (await getSetting<boolean>("bot_paused")) return "done";

  if (text === "__STOP_INFO__") {
    await sendToUser(phone, await msg("stop_info"), { dedupeKey: gateKey, deferOnFailure: true });
    return done();
  }

  // A person from the Page inbox has this conversation. When their time is up, BS says it is back (disclosure rule).
  if (user.humanUntil) {
    if (user.humanUntil.getTime() > Date.now()) return done();
    await d.update(users).set({ humanUntil: null }).where(eq(users.phone, phone));
    await sendToUser(phone, await msg("bot_resumed"), { dedupeKey: `botback-${messageId}`, deferOnFailure: true });
  }

  if (await isRateLimited(phone)) {
    const bucket = Math.floor(Date.now() / 60_000);
    await sendToUser(phone, await msg("rate_limited"), { dedupeKey: `ratelimit-${phone}-${bucket}` });
    return done();
  }

  // The admin's similar words: from here on the message reads as the plain reply it stands for. The stored one is unchanged.
  if (text) {
    text = await meantText(user, text, m.createdAt);
    m = { ...m, rawText: text };
  }

  if (user.status !== "active") {
    // Nothing the user sends is kept until they have agreed to the privacy terms.
    if (!user.consentAt) await scrubMessages(phone);
    if (user.status === "new" || user.status === "consent_declined") {
      await d.update(users).set({ status: "awaiting_age" }).where(eq(users.phone, phone));
      await sendToUser(phone, await msg("welcome_age_gate"), { dedupeKey: gateKey, deferOnFailure: true, ...(await yesNo()) });
      return done();
    }
    // Sent before they could see our last message: a tap on an ad sends several at once, and none of them answers it.
    if (await answeredSince(phone, m.createdAt)) return done();
    if (!text) {
      // A sticker, like, photo or voice note: say so once, with the question again and its buttons.
      const notice = await msg(m.type === "voice" && !(await getSetting<boolean>("voice_enabled")) ? "voice_not_supported" : "voice_before_consent");
      const reply = `${notice}\n\n${await msg(user.status === "awaiting_age" ? "welcome_age_gate" : "consent_request")}`;
      if (!(await justSaid(phone, reply))) await sendToUser(phone, reply, { dedupeKey: `${VOICE_NOTICE_KEY}${messageId}`, deferOnFailure: true, ...(await yesNo()) });
      return done();
    }
    if (user.status === "awaiting_age") {
      let verdict = parseAgeGate(text, await getSetting<number>("min_age_gate"));
      if (verdict === "unclear") {
        const read = await interpretGateReply("age", await msg("welcome_age_gate"), text);
        verdict = read === "yes" ? "adult" : read === "no" ? "minor" : "unclear";
      }
      if (verdict === "minor") {
        const goodbye = await msg("underage_end");
        await endUnderage(phone);
        await getChannel().sendText(phone, goodbye); // deliberately not logged: the conversation has been removed
        return "done";
      }
      if (verdict === "unclear") {
        await sendToUser(phone, await msg("age_gate_retry"), { dedupeKey: gateKey, deferOnFailure: true, ...(await yesNo()) });
        return done();
      }
      await d.update(users).set({ status: "awaiting_consent", ageConfirmedAt: new Date() }).where(eq(users.phone, phone));
      await sendToUser(phone, await msg("consent_request"), { dedupeKey: gateKey, deferOnFailure: true, ...(await yesNo()) });
      return done();
    }
    if (user.status === "awaiting_consent") {
      let answer = parseYesNo(text);
      if (answer === "unclear") answer = await interpretGateReply("consent", await msg("consent_request"), text);
      if (answer === "unclear") {
        await sendToUser(phone, await msg("consent_retry"), { dedupeKey: gateKey, deferOnFailure: true, ...(await yesNo()) });
        return done();
      }
      if (answer === "no") {
        await d.update(users).set({ status: "consent_declined" }).where(eq(users.phone, phone));
        await sendToUser(phone, await msg("consent_declined"), { dedupeKey: gateKey, deferOnFailure: true });
        return done();
      }
      // Every profile is built by asking questions: the system asks the first one, the agent the rest.
      // The contact number comes last, after the profile.
      await d.update(users).set({ status: "active", consentAt: new Date() }).where(eq(users.phone, phone));
      const first = await getNextQuestion(phone);
      const start = await msg("profile_start");
      await sendToUser(phone, first ? `${start}\n\n${first.bengaliText}` : start, { dedupeKey: gateKey, deferOnFailure: true });
      if (first) await recordAsk(phone, first.key, first.bengaliText, messageId);
      return done();
    }
    return done();
  }

  // They are within reach again: a photo they were allowed to see while they were away goes out first.
  await deliverWaitingPhotos(phone);

  if (m.type === "voice" && !(await getSetting<boolean>("voice_enabled"))) return voiceNotSupported();

  // A greeting after a break: pick up exactly where they left off, without asking whether to continue. With
  // nothing left to ask, it is answered with where their search stands.
  if (m.type === "text" && isGreeting(text)) {
    if (!user.profileComplete) await skipExhausted(phone); // a greeting does not buy a fourth ask either
    if (!user.profileComplete && (await refreshCompletion(phone)).profileCompleted) {
      user.profileComplete = true; // every answer was in, but the profile had never been marked complete
      await inngest.send({ id: `complete-${messageId}`, name: "profile/completed", data: { phone } });
    }
    const step = pendingContactStep(user);
    if (step === "whatsapp" || step === "photo") await giveUpContactStep(user, step, messageId, null);
    let resume = await resumePrompt(user);
    if (!resume && user.profileComplete && !(await visibleMatches(phone)).length && (await reopenForMaritalWish(phone))) {
      user.profileComplete = false;
      resume = await resumePrompt(user);
    }
    if (resume) {
      await sendToUser(phone, `${await msg("welcome_back")}\n\n${resume.text}`, { dedupeKey: gateKey, deferOnFailure: true, requestPhone: resume.requestPhone });
      if (resume.question) await recordAsk(phone, resume.question.key, resume.question.bengaliText, messageId);
      return done();
    }
    if (user.profileComplete && !(await photoAnswerPending(user))) {
      const parts = [await msg("status_greeting"), await matchStatus(user)];
      if (await photoReminderDue(user)) parts.push(await photoReminder(phone));
      await sendToUser(phone, parts.join("\n\n"), { dedupeKey: gateKey, deferOnFailure: true });
      return done();
    }
  }

  const contactStep = pendingContactStep(user);
  if (contactStep) {
    const handled = await contactStepReply(m, user, contactStep, gateKey);
    if (handled) return done();
  }
  if (!contactStep && user.profileComplete && m.type === "text" && (await photoReply(user, text, gateKey))) return done();

  if (m.type === "voice") return "voice";
  if (m.type === "image") return "image";
  if (m.type === "document") return "document";
  if (m.type === "text" && text.trim()) return "agent";
  // Left out of the AI's history like the voice notice, so the question before it is still the one being answered.
  const unsupported = await msg("unsupported_type");
  if (!(await justSaid(phone, unsupported))) await sendToUser(phone, unsupported, { dedupeKey: `${VOICE_NOTICE_KEY}${messageId}`, deferOnFailure: true });
  return done();
}

/** BS has written to them since `at`. */
async function answeredSince(phone: string, at: Date): Promise<boolean> {
  const [row] = await db().select({ id: messages.id }).from(messages)
    .where(and(eq(messages.phone, phone), eq(messages.direction, "outbound"), gt(messages.createdAt, at))).limit(1);
  return !!row;
}

/** BS's last message to them was exactly this: a second sticker or voice note in a row gets no second notice. */
async function justSaid(phone: string, text: string): Promise<boolean> {
  const [last] = await db().select({ rawText: messages.rawText }).from(messages)
    .where(and(eq(messages.phone, phone), eq(messages.direction, "outbound"))).orderBy(desc(messages.createdAt)).limit(1);
  return last?.rawText === text;
}

/**
 * What to send when the AI could not answer. While the profile is unfinished the next question needs no AI, so
 * it is asked, and the conversation keeps going. It is not counted as an ask: an outage must not use up a question's tries.
 */
export async function fallbackText(phone: string): Promise<string> {
  const [user] = await db().select().from(users).where(eq(users.phone, phone));
  if (user?.status === "active" && !user.profileComplete) {
    const next = await getNextQuestion(phone);
    if (next) return `${await msg("fallback_next_question")}\n\n${next.bengaliText}`;
  }
  return msg("fallback");
}

/**
 * What this person still owes us, most important first: the contact step, the next profile question, a question
 * the other side of a match asked them, then a proposal they have not opened. Null when nothing is waiting.
 */
export async function resumePrompt(user: typeof users.$inferSelect): Promise<{ text: string; requestPhone: boolean; question?: { key: string; bengaliText: string } } | null> {
  const phone = user.phone;
  if (!user.profileComplete) {
    const next = await getNextQuestion(phone);
    if (next) return { text: next.bengaliText, requestPhone: false, question: next };
  }
  const step = pendingContactStep(user);
  if (step) return { text: await contactQuestion(step, user), requestPhone: step === "number" };
  const [question] = await questionsFor(phone);
  if (question) return { text: await msg("match_question_to_owner", { question: question.question }), requestPhone: false };
  const { photoRequests } = schema;
  const [photoRequest] = await db().select().from(photoRequests).where(and(eq(photoRequests.owner, phone), eq(photoRequests.status, "pending"))).limit(1);
  if (photoRequest) return { text: await photoRequestText(photoRequest), requestPhone: false };
  const offered = (await visibleMatches(phone)).find((m) => stepFor(m, phone) === "offered");
  if (offered) return { text: await offerText(offered, phone), requestPhone: false };
  return null;
}

/**
 * Asking for the other side's photo, and a plain yes or no to one of our photo questions, do not depend on the
 * LLM: an answer it thanked for but did not record would leave the other side without the photo. Anything longer
 * or ambiguous goes to the agent. Returns true when it was handled.
 */
async function photoReply(user: typeof users.$inferSelect, text: string, gateKey: string): Promise<boolean> {
  const phone = user.phone;
  const answer = async (key: Parameters<typeof msg>[0]) => { await sendToUser(phone, await msg(key), { dedupeKey: gateKey, deferOnFailure: true }); return true; };

  if (isPhotoAsk(text)) {
    const opened = (await visibleMatches(phone)).filter((m) => stepFor(m, phone) !== "offered");
    if (opened.length !== 1) return false;
    const res = await requestPhoto(phone, opened[0]!.id);
    if (!res.ok) return false;
    return answer(({ sent: "photo_sent_note", waiting: "photo_send_delayed", asked: "photo_request_sent", denied: "photo_denied", no_photo: "photo_none", all_shown: "photo_all_shown" } as const)[res.outcome]);
  }

  if (text.trim().split(/\s+/).length > 3 || text.includes("?")) return false;
  const yes = isExplicitYes(text);
  if (!yes && parseYesNo(text) !== "no") return false;
  const [last] = await db().select({ text: messages.rawText }).from(messages)
    .where(and(eq(messages.phone, phone), eq(messages.direction, "outbound"), notInArray(messages.status, ["failed", "skipped_window"]),
      or(isNull(messages.dedupeKey), notLike(messages.dedupeKey, `${VOICE_NOTICE_KEY}%`))))
    .orderBy(desc(messages.createdAt)).limit(1);
  if (!last?.text) return false;

  const { photoRequests } = schema;
  const pending = await db().select().from(photoRequests).where(and(eq(photoRequests.owner, phone), eq(photoRequests.status, "pending")));
  for (const req of pending) {
    if (!last.text.includes(await photoRequestText(req))) continue;
    const res = await respondToPhotoRequest(phone, req.id, yes, text);
    if (!res.ok) return false;
    return answer(({ sent: "photo_allowed_sent", waiting: "photo_allowed_waiting", asked: "photo_request_sent", denied: "photo_refused_ack", no_photo: "photo_none", all_shown: "photo_allowed_sent" } as const)[res.outcome]);
  }
  if (user.photoShareConsent == null && last.text.includes(await msg("photo_consent_question")) && (await approvedPhoto(phone))) {
    const res = await setPhotoConsent(phone, yes, text);
    return res.ok && answer(yes ? "photo_consent_yes" : "photo_consent_no");
  }
  return false;
}

/** A yes/no about photos is still open (theirs?, who may see it?, a request from a proposal): the agent follows it up. */
async function photoAnswerPending(user: typeof users.$inferSelect): Promise<boolean> {
  const { photos, photoRequests } = schema;
  const [unconfirmed] = await db().select({ id: photos.id }).from(photos).where(and(eq(photos.phone, user.phone), isNull(photos.ownerConfirmedAt))).limit(1);
  if (unconfirmed) return true;
  const [request] = await db().select({ id: photoRequests.id }).from(photoRequests)
    .where(and(eq(photoRequests.owner, user.phone), eq(photoRequests.status, "pending"))).limit(1);
  if (request) return true;
  return user.photoShareConsent == null && (await hasAnyPhoto(user.phone));
}

const extFor = (mime: string) =>
  mime.includes("pdf") ? "pdf" : mime.includes("jpeg") ? "jpg" : mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : mime.includes("mpeg") ? "mp3"
  : mime.startsWith("audio/") ? "ogg" : "bin";

/** Downloads from the channel and stores privately. Returns false when the file was refused. */
export async function storeMedia(messageId: string, folder: "voice" | "photos"): Promise<boolean> {
  const d = db();
  const [m] = await d.select().from(messages).where(eq(messages.id, messageId));
  if (!m?.mediaId) return false;
  if (m.mediaKey) return true;
  let stage = "download";
  try {
    const downloaded = await getChannel().downloadMedia(m.mediaId, await getSetting<number>("max_media_bytes"));
    stage = "optimize";
    // Photos are shrunk to the size limit and stripped of metadata (GPS) before anything keeps or sends them.
    const file = folder === "photos" ? await optimizeImage(downloaded, await getSetting<number>("max_photo_bytes")) : downloaded;
    stage = "store";
    const key = `${folder}/${m.phone.replace(/\D/g, "")}/${m.id}.${extFor(file.mime)}`;
    await getStorage().put(key, file.bytes, file.mime);
    await d.update(messages).set({ mediaKey: key, mediaMime: file.mime }).where(eq(messages.id, messageId));
    return true;
  } catch (err) {
    if (!(err instanceof MediaTooLargeError)) {
      // The cause must be visible: without it a failed photo only shows as a late "try again" to the user.
      logger.error({ err, messageId, stage, folder }, "media could not be stored");
      throw err;
    }
    await sendToUser(m.phone, await msg("file_too_large"), { dedupeKey: `toolarge-${messageId}` });
    await markProcessed(messageId);
    return false;
  }
}

/** Errors that a retry cannot fix: missing settings, a download the channel refused, or audio the transcriber refused. Retrying them only delays the reply. */
export const isPermanentMediaError = (err: unknown) => isConfigError(err) || isPermanentTranscribeError(err) || (err instanceof Error && err.name === "PermanentMediaError");

/** Returns true when there is usable text to continue with. */
export async function transcribeMessage(messageId: string): Promise<boolean> {
  const d = db();
  const [m] = await d.select().from(messages).where(eq(messages.id, messageId));
  if (!m?.mediaKey) return false;
  if (m.transcript) return true;
  const file = await getStorage().get(m.mediaKey);
  let result: Transcription;
  try {
    result = await getTranscriber().transcribe(file.bytes, file.mime);
  } catch (err) {
    // The user only sees "please type it", so the real cause (key, limit, file type) must be in the log.
    logger.error({ err, messageId, mime: file.mime, bytes: file.bytes.byteLength }, "voice note could not be transcribed");
    throw err;
  }
  logger.info({ messageId, groqSeconds: result.seconds }, "voice note transcribed");
  const minChars = await getSetting<number>("min_transcript_chars");
  const usable = result.text.trim().length >= minChars;
  await d.update(messages).set({ transcript: usable ? result.text.trim() : null, usageSeconds: result.seconds }).where(eq(messages.id, messageId));
  return usable;
}

export async function askToRetype(messageId: string) {
  const [m] = await db().select().from(messages).where(eq(messages.id, messageId));
  if (!m) return;
  await sendToUser(m.phone, await msg("voice_unclear"), { dedupeKey: `voiceretry-${messageId}` });
  await markProcessed(messageId);
}

/** Photos this close together were sent as one batch (Messenger delivers an album as separate images). */
const PHOTO_BATCH_MS = 60_000;

/** Stores a photo. The permission question is asked once, with the first photo, however many follow. */
export async function handleImage(messageId: string) {
  const d = db();
  const [m] = await d.select().from(messages).where(eq(messages.id, messageId));
  if (!m?.mediaKey) return;
  // At the photo step we have just asked for their photos, so a picture sent now is one, and shareable at once.
  const [user] = await d.select().from(users).where(eq(users.phone, m.phone));
  const atPhotoStep = pendingContactStep(user) === "photo";
  const [existing] = await d.select().from(schema.photos).where(and(eq(schema.photos.messageId, messageId)));
  if (!existing) await d.insert(schema.photos).values({ phone: m.phone, r2Key: m.mediaKey, messageId, ownerConfirmedAt: atPhotoStep ? new Date() : null });

  // An earlier photo already brought up the question this one would ask: who may see them, or whether they are theirs.
  const { photos } = schema;
  const [earlier] = await d.select({ createdAt: photos.createdAt }).from(photos).where(and(
    eq(photos.phone, m.phone), or(isNull(photos.messageId), ne(photos.messageId, messageId)),
    atPhotoStep ? or(isNull(photos.approvedByAdmin), eq(photos.approvedByAdmin, true)) : isNull(photos.ownerConfirmedAt),
  )).orderBy(desc(photos.createdAt)).limit(1);
  const sameBatch = !!earlier && Date.now() - earlier.createdAt.getTime() < PHOTO_BATCH_MS;
  if (!sameBatch) {
    const ack = earlier ? "photo_added" : atPhotoStep ? "photo_step_received" : "photo_received";
    await sendToUser(m.phone, await msg(ack), { dedupeKey: `photoack-${messageId}` });
  }
  await markProcessed(messageId);
}

export async function embedMessage(messageId: string) {
  const d = db();
  const [m] = await d.select().from(messages).where(eq(messages.id, messageId));
  if (!m) return false;
  const text = messageText(m);
  if (!text.trim()) return false;
  const embedding = await getEmbedder().embed(text, "passage");
  await d.insert(schema.messageEmbeddings).values({ messageId, phone: m.phone, embedding }).onConflictDoNothing();
  return true;
}

/** A file (PDF, Word) is not read: profiles are built only by asking questions. Nothing is downloaded or kept. */
export async function documentNotRead(messageId: string) {
  const [m] = await db().select().from(messages).where(eq(messages.id, messageId));
  if (!m) return;
  await sendToUser(m.phone, await msg("document_not_read"), { dedupeKey: `docnotread-${messageId}` });
  await markProcessed(messageId);
}

/** Accepts a typed Bangladeshi or international number, alone or inside a sentence. Returns E.164 or null. */
export function parseTypedPhone(text: string): string | null {
  const bd = normalizeWalletNumber(text);
  if (bd) return `+88${bd}`;
  const ascii = toAsciiDigits(text);
  const inside = ascii.match(/(?:\+?88[\s-]*)?0[\s-]*1[3-9](?:[\s-]*\d){8}/)?.[0];
  if (inside) return parseTypedPhone(inside.replace(/[\s-]/g, ""));
  const compact = ascii.replace(/[\s-]/g, "");
  return /^\+\d{8,15}$/.test(compact) ? compact : null;
}

/**
 * A spoken yes or no at the WhatsApp and photo steps counts like a typed one. The agent cannot record these, so
 * without this the same question would come back after every voice note. Returns true when it was handled.
 */
export async function contactVoiceReply(messageId: string): Promise<boolean> {
  const d = db();
  const [m] = await d.select().from(messages).where(eq(messages.id, messageId));
  if (!m?.transcript) return false;
  if (m.processedAt) return true; // a retry after the reply went out
  const [user] = await d.select().from(users).where(eq(users.phone, m.phone));
  const step = pendingContactStep(user);
  if (!user || !step || step === "number") return false; // a spoken number is too easily misheard
  const handled = await contactStepReply({ ...m, type: "text", rawText: await meantText(user, m.transcript, m.createdAt) }, user, step, `gate-${messageId}`);
  if (handled) await markProcessed(messageId);
  return handled;
}

/**
 * Called when the WhatsApp or photo question got no usable answer and is about to be asked again. Returns true once
 * it has been asked max_question_asks times: the step is then closed and the admin sees what they wrote. WhatsApp
 * counts as "no", and photos stay behind a permission each time. The number itself is never skipped: without it
 * nobody can be matched.
 */
async function giveUpContactStep(user: typeof users.$inferSelect, step: "whatsapp" | "photo", messageId: string, text: string | null): Promise<boolean> {
  const phone = user.phone;
  const hasPhoto = step === "photo" && (await hasAnyPhoto(phone));
  const key = step === "whatsapp" ? WHATSAPP_KEY : hasPhoto ? PHOTO_CONSENT_KEY : PHOTO_SEND_KEY;
  // The first ask went out with the step before it, so this many unclear replies means this many asks.
  const failed = await recordAsk(phone, key, await contactQuestion(step, user), messageId);
  if (text) await recordUnclearReply(phone, key, messageId, text);
  if (failed < (await getSetting<number>("max_question_asks"))) return false;
  await markSkipped(phone, key);
  const fields = step === "whatsapp" ? { contactHasWhatsapp: false } : { photoStepDone: true, ...(hasPhoto ? { photoShareConsent: false } : {}) };
  await db().update(users).set({ ...fields, updatedAt: new Date() }).where(eq(users.phone, phone));
  Object.assign(user, fields);
  if (step === "whatsapp" && user.contactPhoneVerified) await inngest.send({ id: `contact-${messageId}`, name: "profile/updated", data: { phone } });
  if (hasPhoto) await settlePhotoRequests(phone);
  return true;
}

const hasManyDigits = (text: string) => (toAsciiDigits(text).match(/\d/g) ?? []).length >= 6;

/**
 * The last onboarding steps, after every profile question: the contact number, whether it has WhatsApp, then
 * photos and whether a proposal may see them without being asked each time. A number shared through the channel's own control is taken as verified; a typed one is too
 * while auto_approve_numbers is on, and otherwise waits for an admin check before the person can be matched. Returns false when the message is
 * something else (a question, say): the agent answers it and reminds them.
 */
async function contactStepReply(
  m: typeof messages.$inferSelect, user: typeof users.$inferSelect, step: "number" | "whatsapp" | "photo", gateKey: string,
): Promise<boolean> {
  const d = db();
  const phone = m.phone;
  if (m.type !== "text") return false; // a photo, a file or a voice note takes its usual path
  const text = m.rawText ?? "";

  if (step === "number") {
    const shared = m.sharedPhone;
    const typed = shared ? null : parseTypedPhone(text);
    if (!shared && !typed) {
      if (!hasManyDigits(text)) return false;
      await sendToUser(phone, await msg("phone_retry"), { dedupeKey: gateKey, deferOnFailure: true, requestPhone: true });
      return true;
    }
    const contactPhone = (shared ?? typed)!;
    const approved = !!shared || (await getSetting<boolean>("auto_approve_numbers"));
    await d.update(users).set({
      contactPhone, contactPhoneVerified: approved, contactPhoneSource: shared ? "messenger_profile" : "typed", contactHasWhatsapp: null, updatedAt: new Date(),
    }).where(eq(users.phone, phone));
    if (!approved) {
      await d.insert(schema.escalations).values({ phone, kind: "verify_phone", reason: `যোগাযোগ নম্বর যাচাই করুন (ফোন করে নিশ্চিত হন): ${contactPhone}` });
    }
    await sendToUser(phone, await contactQuestion("whatsapp", { phone, contactPhone }), { dedupeKey: gateKey, deferOnFailure: true });
    return true;
  }

  if (step === "photo") return photoStepReply(m, user, gateKey);

  let answer = parseYesNo(text);
  if (answer === "unclear" && !text.includes("?")) {
    answer = await interpretGateReply("whatsapp", await contactQuestion("whatsapp", user), text);
  }
  if (answer === "unclear") {
    if (await giveUpContactStep(user, "whatsapp", m.id, text)) {
      if (text.includes("?")) return false; // the agent answers it, and goes on with the photo step
      await sendToUser(phone, `${await msg("question_skipped")}\n\n${await contactQuestion("photo", user)}`, { dedupeKey: gateKey, deferOnFailure: true });
      return true;
    }
    if (text.trim().split(/\s+/).length > 3) return false; // a sentence: let the agent answer and ask again
    await sendToUser(phone, await msg("whatsapp_retry"), { dedupeKey: gateKey, deferOnFailure: true });
    return true;
  }
  await d.update(users).set({ contactHasWhatsapp: answer === "yes", updatedAt: new Date() }).where(eq(users.phone, phone));
  await sendToUser(phone, await contactQuestion("photo", user), { dedupeKey: gateKey, deferOnFailure: true });
  // Matching skipped this person while the number was missing; start it now. Photos are not needed for it.
  if (user.contactPhoneVerified) await inngest.send({ id: `contact-${m.id}`, name: "profile/updated", data: { phone } });
  return true;
}

/**
 * The photo step: may a proposal that asks see their photo without asking them each time? A yes must be explicit
 * (as for any photo release); no LLM reading counts. "No" keeps the per-request question. Photos themselves arrive
 * as images and are handled by handleImage.
 */
/**
 * The photo step, in two parts: first the photos, then (once one has arrived) who may see them. Photos themselves
 * arrive as images and are handled by handleImage, whose reply asks the consent question.
 */
async function photoStepReply(m: typeof messages.$inferSelect, user: typeof users.$inferSelect, gateKey: string): Promise<boolean> {
  const phone = m.phone;
  const text = m.rawText ?? "";
  // "I will not share a photo" ends the step and the reminders.
  if (isPhotoRefusal(text)) {
    await declinePhoto(phone);
    await db().update(users).set({ photoShareConsent: false }).where(eq(users.phone, phone));
    await finishOnboarding(phone, user, [await msg("photo_declined_ack")], gateKey);
    return true;
  }
  const yesNo = parseYesNo(text);
  const later = /পরে|এখন\s*না|এখন\s*নেই|pore|later|not\s*now|ekhon\s*na/i.test(text);

  if (!(await hasAnyPhoto(phone))) {
    // No photo yet. "Yes" means they are about to send one; "no" or "later" finishes, and reminders follow.
    if (later || yesNo === "no") {
      await db().update(users).set({ photoStepDone: true, updatedAt: new Date() }).where(eq(users.phone, phone));
      await photoReminder(phone); // counts as this period's reminder
      await finishOnboarding(phone, user, [await msg("photo_later_ack")], gateKey);
      return true;
    }
    if (yesNo === "yes" || isExplicitYes(text)) {
      await sendToUser(phone, await msg("photo_send_waiting"), { dedupeKey: gateKey, deferOnFailure: true });
      return true;
    }
    if (await giveUpContactStep(user, "photo", m.id, text)) {
      if (text.includes("?")) return false;
      await photoReminder(phone); // counts as this period's reminder
      await finishOnboarding(phone, user, [await msg("photo_later_ack")], gateKey);
      return true;
    }
    if (text.trim().split(/\s+/).length > 3 || text.includes("?")) return false; // a sentence or a question: the agent answers and asks again
    await sendToUser(phone, await msg("photo_step_retry"), { dedupeKey: gateKey, deferOnFailure: true });
    return true;
  }

  // A photo is in: the answer is about who may see it. A yes must be explicit.
  const answer = yesNo === "no" ? "no" : yesNo === "yes" || isExplicitYes(text) ? "yes" : "unclear";
  if (answer === "unclear") {
    if (await giveUpContactStep(user, "photo", m.id, text)) {
      if (text.includes("?")) return false;
      await finishOnboarding(phone, user, [], gateKey);
      return true;
    }
    if (text.trim().split(/\s+/).length > 3 || text.includes("?")) return false;
    await sendToUser(phone, await msg("photo_consent_question"), { dedupeKey: gateKey, deferOnFailure: true });
    return true;
  }
  await db().update(users).set({ photoStepDone: true, photoShareConsent: answer === "yes", updatedAt: new Date() }).where(eq(users.phone, phone));
  // Yes to showing "your photos" also says the ones sent before this step are theirs: not asked separately.
  if (answer === "yes") {
    await db().update(schema.photos).set({ ownerConfirmedAt: new Date() }).where(and(eq(schema.photos.phone, phone), isNull(schema.photos.ownerConfirmedAt)));
  }
  await settlePhotoRequests(phone); // answers requests that were waiting for a photo
  await finishOnboarding(phone, user, [], gateKey);
  return true;
}

async function finishOnboarding(phone: string, user: typeof users.$inferSelect, extra: string[], gateKey: string) {
  const done = await msg(user.contactPhoneVerified ? "contact_done" : "contact_done_unverified");
  await sendToUser(phone, [done, ...extra, ...(await completionNotes(phone))].join("\n\n"), { dedupeKey: gateKey, deferOnFailure: true });
  await askForNotifications(phone); // onboarding is done: the natural moment to ask about new-proposal alerts
}
