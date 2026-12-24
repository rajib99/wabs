import { env } from "@/lib/env";
import { logger } from "@/lib/logger";

export type Email = { to: string[]; subject: string; text: string };

/** Tests and the simulator read sent emails from here instead of Resend. */
export const sentEmails: Email[] = [];

/**
 * Sends a plain-text email to the admin through Resend. Without RESEND_API_KEY on the server it is skipped and
 * logged, so a missing mail setup never holds up a payment. A refusal from Resend is thrown, for the caller to retry.
 */
export async function sendEmail(email: Email): Promise<"sent" | "not_configured" | "no_recipients"> {
  if (!email.to.length) return "no_recipients";
  if (process.env.EMAIL_TRANSPORT === "mock") {
    sentEmails.push(email);
    return "sent";
  }
  const cfg = env.resend();
  if (!cfg) {
    logger.warn("email not sent: RESEND_API_KEY is not set");
    return "not_configured";
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: cfg.EMAIL_FROM, to: email.to, subject: email.subject, text: email.text }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    // Resend's own message (e.g. an unverified sending domain), never the key.
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(`Resend refused the email: ${res.status} ${body.message ?? ""}`.trim());
  }
  return "sent";
}
