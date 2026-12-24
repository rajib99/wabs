import { hasToolMarkup, stripToolMarkup } from "@/lib/ai/text-tool-calls";
import { and, eq, notInArray, sql } from "drizzle-orm";
import { type ChatMessage, getLLM, type LLMUsage } from "@/lib/ai";
import { audit } from "@/lib/audit";
import { db, schema } from "@/lib/db";
import { logger } from "@/lib/logger";
import { getNextQuestion, openQuestions, refreshCompletion, skipExhausted } from "@/lib/profile";
import { meantText } from "@/lib/chat-questions";
import { loadAnswerWords, loadAttempts, recordAsk, recordUnclearReply, wordValue } from "@/lib/unclear";
import { guardReply, isGreeting, looksLikeInjection } from "@/lib/safety";
import { getSetting, msg } from "@/lib/settings";
import { photoReminder, photoReminderDue } from "@/lib/photos";
import { completionNotes, contactQuestion, pendingContactStep } from "./contact";
import { buildContext, markConfirmationsAsked } from "./context";
import { queueText } from "./outbound";
import { executeTool, TOOL_DEFINITIONS, TOOL_SCHEMAS, type ToolName, type TurnState } from "./tools";

const MAX_ROUNDS = 6;

export type TurnResult = {
  replyKey: string; profileChanged: boolean; profileCompleted: boolean;
  /** The reply asks for the contact number, so it goes out with the channel's share button. */
  requestPhone: boolean;
};

export const replyKey = (messageId: string) => `reply-${messageId}`;

/**
 * The model sometimes thanks the person and moves on without calling save_answer, so the question comes back later.
 * Its reply is then held back once, and it is told what the database still misses. Null when nothing is open.
 */
async function unsavedReminder(phone: string): Promise<string | null> {
  const open = await openQuestions(phone);
  if (!open.length) return null;
  return `Your reply was NOT sent, because no answer was saved this turn. Thanking the user does not save anything: only a successful save_answer call does. The database still has no settled answer for these questions, in this order: ${JSON.stringify(open.map((q) => ({ key: q.key, text: q.bengaliText, type: q.fieldType, options: q.options })))}
For every one the user has already answered, in the last message or anywhere earlier in this conversation, call save_answer now, one call per question, with an allowed value. Save only what the user really said, never a guess. Then write your reply again, in Bengali: ask the first question that is still unanswered, or ask about the last message if it was unclear. Do not mention this note, and never say that all the information is complete while a question is open.`;
}

/** "All information received", "every question is answered", "your profile is complete". */
const CLAIMS_DONE = /সব (তথ্য|প্রশ্ন|উত্তর)|সকল (তথ্য|প্রশ্ন)|প্রোফাইল(টি)? (সম্পূর্ণ|সম্পন্ন|তৈরি হয়ে গেছে)/;

/** After this many times, an answer the model did not save is stored as the person wrote it. */
const MAX_ASKS = 2;

/**
 * Stops a question from being asked forever. When it has been asked MAX_ASKS times and the model still saved
 * nothing for it, the reply itself is the answer, if it is valid for that question. Never for a question or a
 * greeting, and never for age, where a misread number could end the conversation as under-age.
 */
async function saveMissedAnswer(question: { key: string; text: string } | null, lastBotText: string, text: string, turn: TurnState): Promise<boolean> {
  // Only when that question was the one just asked: otherwise the message answers something else.
  if (!question || !lastBotText.includes(question.text) || question.key === "age" || turn.ended || !text.trim() || text.includes("?") || isGreeting(text)) return false;
  if ((await getNextQuestion(turn.phone))?.key !== question.key) return false; // saved, or no longer applies
  const { messages: m, profileAnswers: a } = schema;
  const [uncertain] = await db().select({ key: a.questionKey }).from(a).where(and(eq(a.phone, turn.phone), eq(a.questionKey, question.key)));
  if (uncertain) return false; // it has an answer, which is double-checked once
  const [asked] = await db().select({ n: sql<number>`count(*)::int` }).from(m).where(and(
    eq(m.phone, turn.phone), eq(m.direction, "outbound"), notInArray(m.status, ["failed", "skipped_window"]),
    sql`position(${question.text} in ${m.rawText}) > 0`,
  ));
  if ((asked?.n ?? 0) < MAX_ASKS) return false;
  const res = await executeTool("save_answer", { question_key: question.key, value: text.trim().slice(0, 500), source: "asked", confidence: 0.8 }, turn);
  const saved = (res as { ok: boolean }).ok;
  if (saved) logger.warn({ messageId: turn.messageId, question: question.key }, "answer stored as written: the model did not save it");
  return saved;
}

/** A reply that is exactly one of the admin's similar words, for a question we asked, is saved before the model runs. */
async function saveByWord(turn: TurnState): Promise<void> {
  const [me] = await db().select({ complete: schema.users.profileComplete }).from(schema.users).where(eq(schema.users.phone, turn.phone));
  if (!me || me.complete) return;
  const [open, words, { asks }] = await Promise.all([openQuestions(turn.phone), loadAnswerWords(), loadAttempts(turn.phone)]);
  for (const q of open) {
    const value = asks.has(q.key) ? wordValue(words, q.key, turn.userText) : undefined;
    if (value === undefined) continue;
    await executeTool("save_answer", { question_key: q.key, value, source: "asked", confidence: 0.95 }, turn);
    return;
  }
}

/** The reply without its questions, so an answer to what the person asked survives when the question after it is dropped. */
const withoutQuestions = (text: string) => text.split(/(?<=[।?!\n])/).filter((s) => !s.trim().endsWith("?")).join("").trim();

/** Counts which open questions a reply asked. The model may reword one; then it is taken to be the next question, which it is told to ask. */
async function countAsks(phone: string, reply: string, messageId: string) {
  const open = await openQuestions(phone);
  const exact = open.filter((q) => reply.includes(q.bengaliText));
  for (const q of exact.length ? exact : open.slice(0, 1)) await recordAsk(phone, q.key, q.bengaliText, messageId);
}

/** Runs the LLM/tool loop. Tools are idempotent, so a retried step converges on the same state. */
export async function runAgentTurn(phone: string, messageId: string, written: string): Promise<TurnResult> {
  const key = replyKey(messageId);
  const [from] = await db().select({ user: schema.users, at: schema.messages.createdAt }).from(schema.messages)
    .innerJoin(schema.users, eq(schema.users.phone, schema.messages.phone)).where(eq(schema.messages.id, messageId));
  const text = from ? await meantText(from.user, written, from.at) : written;
  if (looksLikeInjection(text)) await audit("user", "safety.injection_suspected", "message", messageId);

  const turn: TurnState = { phone, messageId, userText: text, profileChanged: false, profileCompleted: false, ended: null, photoAsked: false };
  await saveByWord(turn);
  const doneByWord = turn.profileCompleted;

  const [systemPrompt, { context, history }] = await Promise.all([getSetting<string>("system_prompt"), buildContext(phone, messageId, text)]);
  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt }, // fixed prefix, so DeepSeek's context cache applies
    { role: "system", content: JSON.stringify(context) },
    ...history,
    { role: "user", content: text },
  ];

  const usage: LLMUsage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
  const llm = getLLM();
  let invalidCalls = 0;
  let reply: string | null = null;
  let draft: string | null = null; // the reply held back by unsavedReminder
  const lastBotText = history.findLast((h) => h.role === "assistant")?.content ?? "";
  let acted = false; // a tool other than the profile ones ran, so the message was not a plain answer

  rounds: for (let round = 0; round < MAX_ROUNDS; round++) {
    const res = await llm.chat({ messages, tools: TOOL_DEFINITIONS });
    usage.promptTokens += res.usage.promptTokens;
    usage.completionTokens += res.usage.completionTokens;
    usage.cachedTokens += res.usage.cachedTokens;

    if (!res.toolCalls.length) {
      const unsaved = !context.profile_complete && draft === null && !turn.answerSaved && !acted && lastBotText && text.trim() && !isGreeting(text);
      const reminder = unsaved ? await unsavedReminder(phone) : null;
      if (reminder) {
        draft = res.content ?? "";
        messages.push({ role: "assistant", content: draft }, { role: "system", content: reminder });
        continue;
      }
      reply = res.content;
      break;
    }
    messages.push({
      role: "assistant",
      content: res.content,
      tool_calls: res.toolCalls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.arguments } })),
    });
    for (const call of res.toolCalls) {
      const tool = TOOL_SCHEMAS[call.name as ToolName];
      let parsed: unknown;
      let error: string | null = tool ? null : `unknown tool ${call.name}`;
      if (tool) {
        try {
          parsed = tool.schema.parse(JSON.parse(call.arguments || "{}"));
        } catch (err) {
          error = `invalid arguments: ${err instanceof Error ? err.message : "bad JSON"}`;
        }
      }
      if (error) {
        // One correction attempt, then the safe reply.
        if (++invalidCalls > 1) break rounds;
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ ok: false, error }) });
        continue;
      }
      acted ||= !["save_answer", "save_preference", "get_next_question"].includes(call.name);
      const result = await executeTool(call.name as ToolName, parsed, turn);
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
      if (turn.ended) break rounds;
    }
  }

  logger.info({ messageId, ...usage }, "agent reply tokens");

  if (turn.ended === "underage") {
    // The conversation is gone, so this reply is not stored or embedded.
    await queueText(phone, await msg("underage_end"), key, usage);
    return { replyKey: key, profileChanged: false, profileCompleted: false, requestPhone: false };
  }

  if (!acted && (await saveMissedAnswer(context.next_question, lastBotText, text, turn))) {
    // The model's reply asked the same question again: move on instead.
    const next = await getNextQuestion(phone);
    reply = [await msg("answer_noted"), ...(next && !turn.profileCompleted ? [next.bengaliText] : [])].join("\n\n");
  }
  if (doneByWord && !acted) reply = await msg("answer_noted"); // the contact question is added below

  // Never a fourth time: a question still open after max_question_asks is dropped, and the next one is asked instead.
  if (!context.profile_complete && !turn.profileCompleted) {
    if (context.next_question && !turn.answerSaved && !isGreeting(text)) await recordUnclearReply(phone, context.next_question.key, messageId, text);
    if ((await skipExhausted(phone)).length) {
      const kept = acted || text.includes("?") ? withoutQuestions(reply ?? "") : "";
      const next = await getNextQuestion(phone);
      reply = [kept || (await msg(turn.answerSaved ? "answer_noted" : "question_skipped")), ...(next ? [next.bengaliText] : [])].join("\n\n");
    }
  }
  // An answer can also settle by being double-checked, with nothing saved this turn: completion is checked every
  // time, or the person would never reach the number, WhatsApp and photo steps.
  if (!context.profile_complete && !turn.profileCompleted) turn.profileCompleted = (await refreshCompletion(phone)).profileCompleted;

  // "We have everything" while a question is open would leave the profile unfinished: ask it instead.
  if (!context.profile_complete && !turn.profileCompleted && !acted && reply && CLAIMS_DONE.test(reply)) {
    const next = await getNextQuestion(phone);
    if (next) reply = [...(turn.answerSaved ? [await msg("answer_noted")] : []), next.bengaliText].join("\n\n");
  }

  const bkash = context.payment_info?.bkash_number;
  const [me] = await db().select().from(schema.users).where(eq(schema.users.phone, phone));
  // Whatever the model wrote, tool markup is never shown: what is left after removing it, or the safe reply.
  if (reply && hasToolMarkup(reply)) {
    logger.warn({ messageId }, "tool markup removed from a reply");
    reply = stripToolMarkup(reply);
  }
  let finalText = guardReply(reply?.trim() || (await msg("fallback")), [...(me?.contactPhone ? [me.contactPhone] : []), ...(bkash ? [bkash] : [])]);

  // All questions answered: the system itself asks for the contact number, then about WhatsApp.
  const contactStep = pendingContactStep(me);
  if (turn.profileCompleted && contactStep) {
    finalText = `${finalText}\n\n${await contactQuestion(contactStep, me!)}`;
  } else if (turn.profileCompleted) {
    finalText = [finalText, ...(await completionNotes(phone))].join("\n\n");
  } else if (turn.photoConsentAsk) {
    finalText = `${finalText}\n\n${await msg("photo_consent_question")}`;
  } else if (!contactStep && me && !turn.photoAsked && (await photoReminderDue(me))) {
    // No photo yet and no refusal: a short reminder now and then, never more than once per photo_reminder_hours.
    finalText = `${finalText}\n\n${await photoReminder(phone)}`;
  }

  await markConfirmationsAsked(phone, [...context.to_confirm.map((c) => c.question_key), ...(turn.recheckedKeys ?? [])]);
  await queueText(phone, finalText, key, usage);
  if (!context.profile_complete && !turn.profileCompleted) await countAsks(phone, finalText, messageId);
  return { replyKey: key, profileChanged: turn.profileChanged, profileCompleted: turn.profileCompleted, requestPhone: contactStep === "number" };
}
