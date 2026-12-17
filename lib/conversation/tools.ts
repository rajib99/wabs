import { z } from "zod";
import type { ToolDefinition } from "@/lib/ai";
import { answerQuestion, askOtherParty, pastMatches, requestMoreMatches, requestNumber, respondToMatch } from "@/lib/matches";
import { submitPayment } from "@/lib/payments";
import { confirmProfilePhoto, declinePhoto, requestPhoto, respondToPhotoRequest, setPhotoConsent } from "@/lib/photos";
import { CONFIDENT, isSettled, loadAnswers, openQuestions, saveAnswer, savePreference } from "@/lib/profile";
import { YOUNGER_GROOM_KEY } from "@/lib/matching/score";
import { endUnderage, escalate, reportMatch } from "@/lib/safety";
import { db, schema } from "@/lib/db";
import { getSetting } from "@/lib/settings";
import { eq } from "drizzle-orm";
import { toAsciiDigits } from "@/lib/text";

const jsonValue = z.union([z.string(), z.number(), z.array(z.union([z.string(), z.number()])), z.object({ min: z.number(), max: z.number() })]);

/** Note: no tool can verify a payment, read another user, or change identity. The phone comes from the server, never from the model. */
export const TOOL_SCHEMAS = {
  save_answer: {
    description: "Save one profile answer the user gave, asked or volunteered. Call once per fact. marital_status is the candidate's own status; preferred_marital_status is which partners they would consider, so an answer about the partner never goes into marital_status. younger_groom_ok is never asked: save yes only when the user says in words that the groom may be the same age as or younger than the bride, and no when they say he must be older; never work it out from an age range. A question's similar_words lists other wordings customers use and the value each one means.",
    schema: z.object({
      question_key: z.string().min(1),
      value: jsonValue,
      source: z.enum(["asked", "volunteered", "inferred"]),
      confidence: z.number().min(0).max(1),
    }),
  },
  save_preference: {
    description: "Save what the user requires in a partner. field is the partner's field. Use is_dealbreaker=true for absolute requirements such as 'only government job'.",
    schema: z.object({
      field: z.enum(["age", "education", "job_type", "religion", "marital_status", "district", "height_cm", "income_range"]),
      operator: z.enum(["eq", "neq", "in", "not_in", "gte", "lte", "between"]),
      value: jsonValue,
      is_dealbreaker: z.boolean(),
    }),
  },
  get_next_question: {
    description: "Get the next profile questions to ask, in priority order. Ask at most 2 per reply.",
    schema: z.object({}),
  },
  respond_to_match: {
    description: "Record the user's decision on a match from active_matches. see_details: they want to see the details of an offered match (the system sends them). interested: they like a match they have seen. decline: not interested.",
    schema: z.object({ match_id: z.string().uuid(), action: z.enum(["see_details", "interested", "decline"]) }),
  },
  ask_other_party: {
    description: "The user has a question for the other side of a match they have seen. BS passes it on and later relays the answer. Write the question in Bengali as the user meant it.",
    schema: z.object({ match_id: z.string().uuid(), question: z.string().min(1).max(300) }),
  },
  answer_question: {
    description: "The user answered a question in pending_questions_for_you. Pass their answer on, in their words.",
    schema: z.object({ question_id: z.string().uuid(), answer: z.string().min(1).max(500) }),
  },
  request_number: {
    description: "The user wants the other side's phone number for a match. The system checks the other side agreed and sends the payment details.",
    schema: z.object({ match_id: z.string().uuid() }),
  },
  get_past_matches: {
    description: "List every proposal sent to this user, numbered from the first, with details for those they opened. Use when they want to see an earlier proposal again or ask how many they got.",
    schema: z.object({}),
  },
  request_more_matches: {
    description: "The user wants more proposals (for example after the call follow-up, or after an earlier one did not work out).",
    schema: z.object({}),
  },
  request_photo: {
    description: "The user wants to see the photos, or more photos, of the other party in a match. Sends them if that party agreed, otherwise asks their permission.",
    schema: z.object({ match_id: z.string().uuid() }),
  },
  respond_to_photo_request: {
    description: "The user answered a request in pending_photo_requests to share their own photo. allow=true only on an explicit yes.",
    schema: z.object({ request_id: z.string().uuid(), allow: z.boolean() }),
  },
  set_photo_consent: {
    description: "The user answered photo_consent_needed: may a suitable proposal that opens their details see their photos too? allow=true only on an explicit yes.",
    schema: z.object({ allow: z.boolean() }),
  },
  decline_photo: {
    description: "The user said plainly that they will not share any photo of themselves at all. Stops the photo reminders. Not for 'no' to who may see a photo.",
    schema: z.object({}),
  },
  confirm_profile_photo: {
    description: "The user answered whether the photos they sent are profile photos. One answer covers all of them; call once.",
    schema: z.object({ is_profile_photo: z.boolean() }),
  },
  submit_payment: {
    description: "Record a bKash payment claim for a match with payment_open=true: the Transaction ID, or if they have none, wallet_last4 (the last 4 digits of the sending number) plus paid_details (when they sent it, how much). Never ask for a full account number.",
    schema: z.object({
      match_id: z.string().uuid(), trx_id: z.string().optional(), wallet_last4: z.string().optional(), paid_details: z.string().max(300).optional(),
    }),
  },
  report_match: {
    description: "The user reports or blocks the other party of a match. Closes the match.",
    schema: z.object({ match_id: z.string().uuid(), reason: z.string().min(1) }),
  },
  escalate_to_human: {
    description: "Hand the conversation to a human admin.",
    schema: z.object({ reason: z.string().min(1) }),
  },
};

export type ToolName = keyof typeof TOOL_SCHEMAS;

export const TOOL_DEFINITIONS: ToolDefinition[] = Object.entries(TOOL_SCHEMAS).map(([name, t]) => ({
  type: "function",
  function: { name, description: t.description, parameters: z.toJSONSchema(t.schema) as Record<string, unknown> },
}));

export type TurnState = {
  phone: string;
  messageId: string;
  userText: string;
  profileChanged: boolean;
  profileCompleted: boolean;
  ended: "underage" | null;
  /** At least one profile answer reached the database this turn. */
  answerSaved?: boolean;
  /** This turn already dealt with photos (a refusal), so no reminder is added. */
  photoAsked: boolean;
  /** A photo was just confirmed after onboarding: the reply ends with the question of who may see it. */
  photoConsentAsk?: boolean;
  /** Uncertain answers whose question get_next_question handed out again this turn: that was their one double-check. */
  recheckedKeys?: string[];
};

export async function executeTool(name: ToolName, args: unknown, turn: TurnState): Promise<unknown> {
  const { phone } = turn;
  switch (name) {
    case "save_answer": {
      const a = TOOL_SCHEMAS.save_answer.schema.parse(args);
      if (a.question_key === YOUNGER_GROOM_KEY && (a.source === "inferred" || a.confidence < CONFIDENT)) return { ok: false, error: "save this only when the user said it clearly in words; if unsure, ask them" };
      if (a.question_key === "age") {
        const age = Number(toAsciiDigits(String(a.value)).replace(/[^\d.]/g, ""));
        if (age > 0 && age < (await getSetting<number>("min_age_gate")) && a.confidence >= 0.8) {
          await endUnderage(phone);
          turn.ended = "underage";
          return { ok: true, note: "Conversation ended." };
        }
      }
      const res = await saveAnswer({ phone, questionKey: a.question_key, value: a.value, source: a.source, confidence: a.confidence, messageId: turn.messageId, directReply: a.source === "asked" });
      if (res.ok) {
        turn.answerSaved = true;
        turn.profileChanged ||= res.profileChanged;
        turn.profileCompleted ||= res.profileCompleted;
        // What the database still misses, so an answer given in the same message is not forgotten.
        const open = res.profileComplete ? [] : (await openQuestions(phone)).slice(0, 2);
        return { ok: true, stored: res.stored, profile_complete: res.profileComplete, still_unanswered: open.map((q) => ({ key: q.key, text: q.bengaliText })) };
      }
      return res;
    }
    case "save_preference": {
      const a = TOOL_SCHEMAS.save_preference.schema.parse(args);
      const res = await savePreference({ phone, field: a.field, operator: a.operator, value: a.value, isDealbreaker: a.is_dealbreaker });
      if (res.ok) turn.profileChanged = true;
      return res;
    }
    case "get_next_question": {
      const [open, answers] = await Promise.all([openQuestions(phone), loadAnswers(phone)]);
      const [user] = await db().select({ complete: schema.users.profileComplete }).from(schema.users).where(eq(schema.users.phone, phone));
      const next = user?.complete ? [] : open.slice(0, 2);
      turn.recheckedKeys = next.map((q) => q.key).filter((k) => answers.some((a) => a.questionKey === k && !isSettled(a)));
      return { questions: next.map((q) => ({ key: q.key, text: q.bengaliText, type: q.fieldType, options: q.options })), profile_complete: next.length === 0 };
    }
    case "respond_to_match": {
      const a = TOOL_SCHEMAS.respond_to_match.schema.parse(args);
      return respondToMatch(phone, a.match_id, a.action);
    }
    case "ask_other_party": {
      const a = TOOL_SCHEMAS.ask_other_party.schema.parse(args);
      return askOtherParty(phone, a.match_id, a.question);
    }
    case "answer_question": {
      const a = TOOL_SCHEMAS.answer_question.schema.parse(args);
      return answerQuestion(phone, a.question_id, a.answer);
    }
    case "request_number":
      return requestNumber(phone, TOOL_SCHEMAS.request_number.schema.parse(args).match_id);
    case "get_past_matches":
      return pastMatches(phone);
    case "request_more_matches":
      return requestMoreMatches(phone);
    case "request_photo":
      return requestPhoto(phone, TOOL_SCHEMAS.request_photo.schema.parse(args).match_id);
    case "respond_to_photo_request": {
      const a = TOOL_SCHEMAS.respond_to_photo_request.schema.parse(args);
      return respondToPhotoRequest(phone, a.request_id, a.allow, turn.userText);
    }
    case "set_photo_consent":
      return setPhotoConsent(phone, TOOL_SCHEMAS.set_photo_consent.schema.parse(args).allow, turn.userText);
    case "decline_photo":
      turn.photoAsked = true;
      return declinePhoto(phone);
    case "confirm_profile_photo": {
      const res = await confirmProfilePhoto(phone, TOOL_SCHEMAS.confirm_profile_photo.schema.parse(args).is_profile_photo);
      if ("consentNeeded" in res && res.consentNeeded) turn.photoConsentAsk = true;
      return res;
    }
    case "submit_payment": {
      const a = TOOL_SCHEMAS.submit_payment.schema.parse(args);
      return submitPayment(phone, a.match_id, a.wallet_last4, a.trx_id, a.paid_details);
    }
    case "report_match": {
      const a = TOOL_SCHEMAS.report_match.schema.parse(args);
      return reportMatch(phone, a.match_id, a.reason);
    }
    case "escalate_to_human":
      return escalate(phone, TOOL_SCHEMAS.escalate_to_human.schema.parse(args).reason);
  }
}
