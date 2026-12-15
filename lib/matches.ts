import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { inngest } from "@/inngest/client";
import { audit } from "@/lib/audit";
import { sendToUser } from "@/lib/conversation/outbound";
import { db, schema } from "@/lib/db";
import { districtLabel } from "@/lib/matching/districts";
import { answersToValues, loadAnswers, loadQuestions, type Question } from "@/lib/profile";
import { sendNumberPaymentInstructions } from "@/lib/payments";
import { sendPhotosWithDetails } from "@/lib/photos";
import { msg } from "@/lib/settings";
import { redactContactInfo, toBengaliDigits } from "@/lib/text";

export type Match = typeof schema.matches.$inferSelect;

export const MATCH_STATES = [
  "proposed", "offered_to_both", "a_interested", "b_interested", "both_interested", "contact_released", "declined", "expired",
  // Only on matches made when the sides were asked one after the other.
  "offered_to_a", "shown_to_a", "offered_to_b", "shown_to_b",
] as const;
export type MatchState = (typeof MATCH_STATES)[number];

/**
 * The state machine. Anything not listed here cannot happen.
 * Both sides are asked at the same time whether they want to see the details. Each then opens them and says whether
 * they are interested at their own pace; how far each one is, is kept as marks in state_timestamps (offered_to_x,
 * shown_to_x, x_interested). Once both are interested, either side may pay for the other's number; each payment
 * releases one direction (contact_released stays open for the other side).
 */
export const TRANSITIONS: Record<MatchState, MatchState[]> = {
  proposed: ["offered_to_both", "declined", "expired"],
  offered_to_both: ["a_interested", "b_interested", "declined", "expired"],
  a_interested: ["both_interested", "declined", "expired"],
  b_interested: ["both_interested", "declined", "expired"],
  both_interested: ["contact_released", "declined", "expired"],
  contact_released: [],
  declined: [],
  expired: [],
  offered_to_a: ["offered_to_both", "a_interested", "declined", "expired"],
  shown_to_a: ["offered_to_both", "a_interested", "declined", "expired"],
  offered_to_b: ["both_interested", "declined", "expired"],
  shown_to_b: ["both_interested", "declined", "expired"],
};

export const isClosed = (state: string) => state === "declined" || state === "expired";

/** Still in progress for matching purposes: a person has at most max_open_matches of these at once. */
export const OPEN_FOR_A = ["proposed", "offered_to_both", "a_interested", "b_interested", "both_interested", "offered_to_a", "shown_to_a", "offered_to_b", "shown_to_b"] as const;
/** The same for b, minus the older matches b has not been told about yet. */
export const OPEN_FOR_B = OPEN_FOR_A.filter((s) => s !== "offered_to_a" && s !== "shown_to_a");

type Sides = Pick<Match, "userA" | "userB">;
type Progress = Sides & Pick<Match, "state" | "stateTimestamps">;
const sideOf = (m: Sides, phone: string) => (m.userA === phone ? "a" : m.userB === phone ? "b" : null);

/** Nobody may learn a match exists until it is offered to them. */
export function isVisibleTo(match: Progress, phone: string): boolean {
  const side = sideOf(match, phone);
  return !!side && match.state !== "proposed" && (`offered_to_${side}` in match.stateTimestamps || `shown_to_${side}` in match.stateTimestamps);
}

export const otherParty = (m: Sides, phone: string) => (m.userA === phone ? m.userB : m.userA);

/** Where the match stands for one person, in the words the agent works with. */
export type MatchStep = "offered" | "viewing" | "waiting_for_other_side" | "both_interested" | "number_shared" | "closed";
export function stepFor(match: Progress, phone: string): MatchStep {
  const side = sideOf(match, phone);
  if (!side || isClosed(match.state) || !isVisibleTo(match, phone)) return "closed";
  if (match.state === "both_interested") return "both_interested";
  if (match.state === "contact_released") return "number_shared";
  if (`${side}_interested` in match.stateTimestamps) return "waiting_for_other_side";
  return `shown_to_${side}` in match.stateTimestamps ? "viewing" : "offered";
}

/**
 * Atomic compare-and-set on state. A retried step that finds the target state already reached
 * re-sends the event, which Inngest dedupes by id, so a crash between the two cannot lose it.
 */
export async function transition(matchId: string, to: MatchState, actor: string, opts: { closeReason?: string; onlyFrom?: MatchState | MatchState[]; marks?: string[] } = {}): Promise<boolean> {
  const { onlyFrom, marks = [], ...extra } = opts;
  const allowedFrom = onlyFrom ? [onlyFrom].flat() : MATCH_STATES.filter((s) => TRANSITIONS[s].includes(to));
  const now = new Date();
  const updated = await db().update(schema.matches).set({
    state: to,
    stateTimestamps: sql`${schema.matches.stateTimestamps} || ${JSON.stringify(Object.fromEntries([to, ...marks].map((k) => [k, now.toISOString()])))}::jsonb`,
    updatedAt: now,
    ...extra,
  }).where(and(eq(schema.matches.id, matchId), inArray(schema.matches.state, allowedFrom))).returning({ id: schema.matches.id });

  if (updated.length) await audit(actor, "match.transition", "match", matchId, { to, ...extra });
  else {
    const [current] = await db().select({ state: schema.matches.state }).from(schema.matches).where(eq(schema.matches.id, matchId));
    if (current?.state !== to) return false;
  }
  await inngest.send({ id: `match-${matchId}-${to}`, name: "match/state.changed", data: { matchId, state: to } });
  return true;
}

export async function getMatch(id: string): Promise<Match | undefined> {
  const [m] = await db().select().from(schema.matches).where(eq(schema.matches.id, id));
  return m;
}

const label = (q: Question | undefined, value: unknown): string => {
  if (value == null) return "জানানো হয়নি";
  const options = Array.isArray(q?.options) ? (q.options as { value: string; label: string }[]) : [];
  return options.find((o) => o.value === value)?.label ?? String(value);
};

/** Card fields only. No name, phone or photo; user-typed text is scrubbed of contact details. */
export async function cardFields(phone: string) {
  const [questions, rows] = await Promise.all([loadQuestions(), loadAnswers(phone)]);
  const a = answersToValues(rows);
  const q = new Map(questions.map((x) => [x.key, x]));
  const free = (v: unknown) => (v == null ? "জানানো হয়নি" : redactContactInfo(String(v)).slice(0, 160));
  return {
    age: a.age == null ? "জানানো হয়নি" : toBengaliDigits(String(a.age)),
    education: label(q.get("education"), a.education),
    profession: free(a.profession),
    job_type: label(q.get("job_type"), a.job_type),
    district: a.district == null ? "জানানো হয়নি" : districtLabel(String(a.district)),
    family: free(a.family_details),
  };
}

export async function matchCardText(viewedPhone: string, score: number): Promise<string> {
  return msg("match_details", { ...(await cardFields(viewedPhone)), match_percent: toBengaliDigits(Math.round(score)) });
}

/**
 * Asks `viewer` whether they want to see the details of a match. Outside the 24-hour window the match_intro
 * template goes instead: a generic alert with no placeholders. The question is asked again once they reply.
 */
/** The "want to see the details?" question for one side of a match. Says so when the other side is already interested. */
export async function offerText(match: Match, viewer: string) {
  return msg(stepFor(match, otherParty(match, viewer)) === "waiting_for_other_side" ? "match_offer_b" : "match_offer", { match_percent: toBengaliDigits(Math.round(match.score)) });
}

async function offerMatch(match: Match, viewer: string) {
  const text = await offerText(match, viewer);
  await sendToUser(viewer, text, { dedupeKey: `offer-${match.id}-${viewer}`, template: "match_intro" });
}

/** Sends the counterparty's details (never a name, number or photo) after the viewer said they want to see them. */
export async function showCard(match: Match, viewer: string) {
  const text = await matchCardText(otherParty(match, viewer), match.score);
  await sendToUser(viewer, text, { dedupeKey: `card-${match.id}-${viewer}`, template: "match_update" });
}

/** Asks the matching engine for someone's next proposal. Inngest debounces per person. */
async function findNextMatch(phone: string) {
  await inngest.send({ name: "matching/run", data: { phone } });
}

/** Closes a match. Declined and expired read identically so nobody can tell who declined. Both sides then get their next proposal. */
export async function closeMatch(matchId: string, to: "declined" | "expired", actor: string, reason: string, skipNotify?: string, onlyFrom?: MatchState) {
  const match = await getMatch(matchId);
  if (!match) return false;
  if (!(await transition(matchId, to, actor, { closeReason: reason, onlyFrom }))) return false;
  const closed = (await getMatch(matchId))!;
  const text = await msg("match_closed");
  for (const phone of [match.userA, match.userB]) {
    if (phone === skipNotify || !isVisibleTo(closed, phone)) continue;
    await sendToUser(phone, text, { dedupeKey: `closed-${matchId}-${phone}`, template: "match_update", deferOnFailure: true });
  }
  // Someone who already paid is owed a decision by a human.
  const paid = await db().select().from(schema.payments)
    .where(and(eq(schema.payments.matchId, matchId), inArray(schema.payments.status, ["pending", "verified"])));
  for (const p of paid) {
    await db().insert(schema.escalations).values({
      phone: p.payerPhone, kind: "refund", matchId, reason: `Payment ${p.trxId ?? "(no TrxID)"} (${p.status}) on a match closed as ${to} (${reason}). Decide refund.`,
    });
  }
  if (reason !== "reported") for (const phone of [match.userA, match.userB]) await findNextMatch(phone);
  return true;
}

export type RespondResult = { ok: true; state: string; note: string } | { ok: false; error: string };

export async function respondToMatch(phone: string, matchId: string, action: "see_details" | "interested" | "decline", actor = "agent"): Promise<RespondResult> {
  const match = await getMatch(matchId);
  if (!match || !isVisibleTo(match, phone)) return { ok: false, error: "match not found" };
  if (isClosed(match.state)) return { ok: false, error: "match is already closed" };
  const step = stepFor(match, phone);

  if (action === "decline") {
    if (step === "number_shared") return { ok: false, error: "the number was already shared; use report_match for a complaint" };
    await closeMatch(matchId, "declined", actor, "party_declined", phone);
    return { ok: true, state: "declined", note: "Closed. Thank the user politely; the system will look for another proposal." };
  }
  if (action === "see_details") {
    if (step !== "offered") return { ok: true, state: match.state, note: "The details were already shown; see card in active_matches." };
    await markOpened(match, phone, actor);
    await showCard(match, phone);
    const withPhotos = await sendPhotosWithDetails(match, phone);
    await deliverPendingQuestions(match, phone);
    return { ok: true, state: match.state, note: `The system has just sent the details${withPhotos ? " and the photos" : ""}. Do not repeat them; reply in one short line.` };
  }
  // interested
  if (step === "offered") return { ok: false, error: "they have not seen the details yet: call see_details first" };
  if (step === "viewing") {
    const state = await markInterested(match, phone, actor);
    if (state === "both_interested") {
      return { ok: true, state, note: "Both sides are interested. The system is telling them so, and how to ask for the number; do not repeat it, just congratulate them in one short line." };
    }
    if (state) return { ok: true, state, note: "Recorded. Tell the user we are waiting for the other side's answer and will let them know." };
    return { ok: false, error: "match is already closed" };
  }
  return { ok: true, state: match.state, note: "No change needed: the user's interest is already recorded." };
}

/**
 * One side opened the details. The match state stays as it is, but the event goes out so that the answer deadline
 * starts again; `opened` tells match-advance there is nothing to send.
 */
async function markOpened(match: Match, phone: string, actor: string) {
  const mark = `shown_to_${sideOf(match, phone)}`;
  const [row] = await db().update(schema.matches).set({
    stateTimestamps: sql`${schema.matches.stateTimestamps} || ${JSON.stringify({ [mark]: new Date().toISOString() })}::jsonb`, updatedAt: new Date(),
  }).where(and(eq(schema.matches.id, match.id), inArray(schema.matches.state, [...OPEN_FOR_A]))).returning({ state: schema.matches.state });
  if (!row) return;
  await audit(actor, "match.opened", "match", match.id, { side: sideOf(match, phone) });
  await inngest.send({ id: `match-${match.id}-${mark}`, name: "match/state.changed", data: { matchId: match.id, state: row.state, opened: true } });
}

/** Records one side's interest. Both may answer at the same moment, so whoever comes second completes the match. */
async function markInterested(match: Match, phone: string, actor: string): Promise<MatchState | null> {
  const side = sideOf(match, phone)!;
  const mine: MatchState = side === "a" ? "a_interested" : "b_interested";
  const otherIsInterested: MatchState[] = side === "a" ? ["b_interested"] : ["a_interested", "offered_to_b", "shown_to_b"];
  const otherIsNot: MatchState[] = side === "a" ? ["offered_to_both", "offered_to_a", "shown_to_a"] : ["offered_to_both"];
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await transition(match.id, "both_interested", actor, { onlyFrom: otherIsInterested, marks: [mine] })) return "both_interested";
    if (await transition(match.id, mine, actor, { onlyFrom: otherIsNot })) return mine;
  }
  return null;
}

/** Runs every send even when one fails, then reports the failure so that Inngest retries. Sends are deduped. */
async function sendAll(sends: (() => Promise<unknown>)[]) {
  const failed: unknown[] = [];
  for (const send of sends) await send().catch((err) => failed.push(err));
  if (failed.length) throw failed[0];
}

/** Advances a match after a state change. Called from the match-advance Inngest function. */
export async function advanceMatch(matchId: string, state: string) {
  const before = await getMatch(matchId);
  if (!before) return;
  // A retry can find its own transition already done: carry on so the offers still go out.
  const resumed = state === "proposed" && before.state === "offered_to_both";
  if (before.state !== state && !resumed) return; // a later change superseded this event
  if (state === "proposed") {
    if (!(await transition(matchId, "offered_to_both", "system", { marks: ["offered_to_a", "offered_to_b"] }))) return;
    await offerToUnanswered(matchId);
  } else if (state === "a_interested" || state === "b_interested") {
    const other = state === "a_interested" ? before.userB : before.userA;
    const side = sideOf(before, other)!;
    if (!isVisibleTo(before, other)) {
      // An older match, where b was to be asked only now.
      await db().update(schema.matches).set({
        stateTimestamps: sql`${schema.matches.stateTimestamps} || ${JSON.stringify({ [`offered_to_${side}`]: new Date().toISOString() })}::jsonb`,
      }).where(eq(schema.matches.id, matchId));
    }
    const match = (await getMatch(matchId))!;
    const step = stepFor(match, other);
    const text = step === "offered" ? await offerText(match, other) : step === "viewing" ? await msg("match_other_interested") : null;
    if (text) await sendToUser(other, text, { dedupeKey: `interest-${matchId}-${other}`, template: "match_update" });
  } else if (state === "both_interested") {
    const accepted = await msg("match_accepted");
    for (const phone of [before.userA, before.userB]) {
      await sendToUser(phone, accepted, { dedupeKey: `accepted-${matchId}-${phone}`, template: "match_update", deferOnFailure: true });
    }
    // Whoever already asked for the number gets the payment details now.
    for (const phone of before.numberRequestedBy) await sendNumberPaymentInstructions(matchId, phone);
  }
}

/** Sends the offer to each side that has not opened the match yet. */
async function offerToUnanswered(matchId: string) {
  const match = (await getMatch(matchId))!;
  await sendAll([match.userA, match.userB].filter((p) => stepFor(match, p) === "offered").map((p) => () => offerMatch(match, p)));
}

/**
 * Matches made when b was asked only after a: b is now asked too, as soon as they have room for another proposal.
 * Runs with the outbound queue, and finds nothing once those matches are through.
 */
export async function offerToWaitingSide(hasRoom: (phone: string) => Promise<boolean>): Promise<number> {
  const rows = await db().select().from(schema.matches).where(inArray(schema.matches.state, ["offered_to_a", "shown_to_a"])).orderBy(asc(schema.matches.createdAt));
  let offered = 0;
  for (const m of rows) {
    if (!(await hasRoom(m.userB))) continue;
    if (!(await transition(m.id, "offered_to_both", "system", { onlyFrom: m.state as MatchState, marks: ["offered_to_b"] }))) continue;
    const now = (await getMatch(m.id))!;
    await sendToUser(m.userB, await offerText(now, m.userB), { dedupeKey: `offer-${m.id}-${m.userB}`, template: "match_intro", deferOnFailure: true });
    offered++;
  }
  return offered;
}

/** Reads the matches the agent may discuss with this user: everything in progress, and numbers already shared. */
export async function visibleMatches(phone: string): Promise<Match[]> {
  const rows = await db().select().from(schema.matches)
    .where(or(eq(schema.matches.userA, phone), eq(schema.matches.userB, phone)))
    .orderBy(desc(schema.matches.createdAt)).limit(20);
  return rows.filter((m) => isVisibleTo(m, phone) && !isClosed(m.state));
}

/**
 * The person wants the other side's number. Payment opens only once both sides are interested, so the other side
 * always agrees before anyone pays. Asking for the number is itself interest.
 */
export async function requestNumber(phone: string, matchId: string): Promise<RespondResult> {
  const match = await getMatch(matchId);
  if (!match || !isVisibleTo(match, phone)) return { ok: false, error: "match not found" };
  if (isClosed(match.state)) return { ok: false, error: "match is already closed" };
  const step = stepFor(match, phone);
  if (step === "offered") return { ok: false, error: "they have not seen the details yet: ask whether they want to see them first" };

  await db().update(schema.matches)
    .set({ numberRequestedBy: sql`array_append(${schema.matches.numberRequestedBy}, ${phone})` })
    .where(and(eq(schema.matches.id, matchId), sql`NOT (${phone} = ANY(${schema.matches.numberRequestedBy}))`));
  await audit(phone === match.userA ? "user_a" : "user_b", "match.number_requested", "match", matchId);

  if (step === "both_interested" || step === "number_shared") {
    const sent = await sendNumberPaymentInstructions(matchId, phone);
    return { ok: true, state: match.state, note: sent };
  }
  if (step === "viewing") {
    const state = await markInterested(match, phone, "agent");
    if (state === "both_interested") {
      return { ok: true, state, note: "Both sides are interested. The system is sending the payment details for the number now; do not repeat them." };
    }
    if (!state) return { ok: false, error: "match is already closed" };
    return { ok: true, state, note: "Recorded. Tell the user we are waiting for the other side; if they agree, the payment details for the number follow." };
  }
  return { ok: true, state: match.state, note: "Waiting for the other side to agree. Tell the user the payment details for the number follow once they agree." };
}

/** Delivers questions that waited until `to` could see the match. */
export async function deliverPendingQuestions(match: Match, to: string) {
  const asker = otherParty(match, to);
  const pending = await db().select().from(schema.matchQuestions)
    .where(and(eq(schema.matchQuestions.matchId, match.id), eq(schema.matchQuestions.asker, asker), eq(schema.matchQuestions.status, "pending")));
  for (const q of pending) {
    // Marked first: a fast reply must find the question waiting. A failed send stays queued and is retried.
    await db().update(schema.matchQuestions).set({ status: "delivered", deliveredAt: new Date() }).where(eq(schema.matchQuestions.id, q.id));
    await sendToUser(to, await msg("match_question_to_owner", { question: q.question }), { dedupeKey: `question-${q.id}`, template: "match_update", deferOnFailure: true });
  }
}

/** Can `phone` already see the details of this match (and so be asked a question about it)? */
const hasSeenDetails = (match: Match, phone: string) => isVisibleTo(match, phone) && !["offered", "closed"].includes(stepFor(match, phone));

/** A question for the other side, passed on by BS. Contact details are stripped: numbers only move through payment. */
export async function askOtherParty(phone: string, matchId: string, question: string): Promise<RespondResult> {
  const match = await getMatch(matchId);
  if (!match || !isVisibleTo(match, phone)) return { ok: false, error: "match not found" };
  if (isClosed(match.state)) return { ok: false, error: "match is already closed" };
  if (stepFor(match, phone) === "offered") return { ok: false, error: "they have not seen the details yet" };
  const clean = redactContactInfo(question.trim()).slice(0, 300);
  if (!clean) return { ok: false, error: "empty question" };

  await db().insert(schema.matchQuestions).values({ matchId, asker: phone, question: clean });
  await audit(phone === match.userA ? "user_a" : "user_b", "match.question_asked", "match", matchId);
  const other = otherParty(match, phone);
  if (hasSeenDetails(match, other)) {
    await deliverPendingQuestions(match, other);
    return { ok: true, state: match.state, note: "Sent to the other side. Tell the user we will pass on the answer when it comes." };
  }
  return { ok: true, state: match.state, note: "Saved. The other side has not opened the proposal yet; the question reaches them when they do, and we will pass on the answer." };
}

export async function answerQuestion(phone: string, questionId: string, answer: string): Promise<RespondResult> {
  const [q] = await db().select().from(schema.matchQuestions).where(eq(schema.matchQuestions.id, questionId));
  if (!q) return { ok: false, error: "question not found" };
  const match = await getMatch(q.matchId);
  if (!match || q.asker === phone || otherParty(match, q.asker) !== phone || !isVisibleTo(match, phone)) return { ok: false, error: "question not found" };
  if (q.status === "answered") return { ok: true, state: match.state, note: "Already answered and passed on." };
  const clean = redactContactInfo(answer.trim()).slice(0, 500);
  if (!clean) return { ok: false, error: "empty answer" };
  await db().update(schema.matchQuestions).set({ status: "answered", answer: clean, answeredAt: new Date() }).where(eq(schema.matchQuestions.id, q.id));
  await sendToUser(q.asker, await msg("match_answer_to_asker", { question: q.question, answer: clean }), {
    dedupeKey: `answer-${q.id}`, template: "match_update", deferOnFailure: true,
  });
  return { ok: true, state: match.state, note: "Passed on to the other side. Thank the user in one short line." };
}

/** Questions the other side asked this person that are waiting for an answer. */
export async function questionsFor(phone: string) {
  const matches = await visibleMatches(phone);
  if (!matches.length) return [];
  const rows = await db().select().from(schema.matchQuestions)
    .where(and(inArray(schema.matchQuestions.matchId, matches.map((m) => m.id)), eq(schema.matchQuestions.status, "delivered")));
  return rows.filter((r) => r.asker !== phone);
}

const STATUS_LABEL: Record<MatchStep, string> = {
  offered: "not opened yet", viewing: "details seen", waiting_for_other_side: "waiting for the other side",
  both_interested: "both interested", number_shared: "number shared", closed: "closed",
};

/** Every proposal this person was sent, numbered from the first, so they can look at an earlier one again. */
export async function pastMatches(phone: string) {
  const rows = await db().select().from(schema.matches)
    .where(or(eq(schema.matches.userA, phone), eq(schema.matches.userB, phone)))
    .orderBy(asc(schema.matches.createdAt));
  const seen = rows.filter((m) => isVisibleTo(m, phone));
  const list = await Promise.all(seen.map(async (m, i) => {
    // Details only for proposals they chose to open; one never opened may still be open to them.
    const opened = `shown_to_${m.userA === phone ? "a" : "b"}` in m.stateTimestamps;
    return {
      number: i + 1,
      match_id: m.id,
      sent_on: m.createdAt.toISOString().slice(0, 10),
      status: isClosed(m.state) ? "closed" : STATUS_LABEL[stepFor(m, phone)],
      card: opened ? await matchCardText(otherParty(m, phone), m.score) : null,
    };
  }));
  return { total_sent: list.length, matches: list };
}

/** Proposals sent to this person so far (the ones they could see). */
export async function matchesSentCount(phone: string): Promise<number> {
  return (await pastMatches(phone)).total_sent;
}

/** The person is ready for more proposals, for example after the call follow-up. */
export async function requestMoreMatches(phone: string) {
  await db().update(schema.users).set({ matchingPaused: false, updatedAt: new Date() }).where(eq(schema.users.phone, phone));
  await findNextMatch(phone);
  return { ok: true as const, note: "Matching resumed. Tell the user we will send a suitable proposal when we find one; promise nothing about when." };
}
