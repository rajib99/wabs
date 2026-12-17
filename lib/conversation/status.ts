import { schema } from "@/lib/db";
import { offerText, stepFor, visibleMatches } from "@/lib/matches";
import { meetsMinimumAge } from "@/lib/matching/find";
import { pendingPaymentsForUser } from "@/lib/payments";
import { answersToValues, loadAnswers } from "@/lib/profile";
import { getSetting, msg } from "@/lib/settings";

type User = typeof schema.users.$inferSelect;

/**
 * Where this person's search stands, in one short message: the proposal in progress, or why there is none yet.
 * Built from the database, never by the LLM, so it cannot promise or invent a match.
 */
export async function matchStatus(user: User): Promise<string> {
  const phone = user.phone;
  const open = await visibleMatches(phone);
  const at = (step: string) => open.find((m) => stepFor(m, phone) === step);

  const agreed = at("both_interested");
  if (agreed) {
    const paid = (await pendingPaymentsForUser(phone)).some((p) => p.matchId === agreed.id && p.status !== "rejected");
    return msg(paid ? "status_payment_pending" : "status_both_interested");
  }
  if (at("viewing")) return msg("status_viewing");
  const offered = at("offered");
  if (offered) return offerText(offered, phone);
  if (at("waiting_for_other_side")) return msg("status_waiting");

  if (user.matchingPaused) return msg("status_paused");
  if (!user.contactPhoneVerified) return msg("status_number_unverified");
  const answers = answersToValues(await loadAnswers(phone));
  // Without these nobody can be proposed. They are missing only when the question was skipped after unclear replies.
  if (answers.age == null || answers.gender == null || answers.religion == null) return msg("status_info_unclear");
  if (!meetsMinimumAge(user.gender, answers, await getSetting("min_match_age"))) return msg("below_legal_age");
  return msg("status_searching");
}
