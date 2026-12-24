import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db, schema } from "@/lib/db";
import { sendEmail, sentEmails } from "@/lib/email";
import { autoApprovePayments, emailNewPayment, submitPayment } from "@/lib/payments";
import { setSetting } from "@/lib/settings";
import { makeMatch, makeUser, sentEvents } from "./helpers";

const A = "+8801711000401", B = "+8801711000402", C = "+8801711000403";
const HOUR = 3600_000;
afterEach(() => { sentEmails.length = 0; });

const paid = async (state = "both_interested", hoursAgo = 7, payer = A, other = B) => {
  await makeUser(payer, "male").catch(() => {}); await makeUser(other, "female").catch(() => {});
  const m = await makeMatch(payer, other, state);
  const [p] = await db().insert(schema.payments).values({ matchId: m.id, payerPhone: payer, trxId: `TRX${Math.random().toString(36).slice(2, 9).toUpperCase()}`, amount: 297, createdAt: new Date(Date.now() - hoursAgo * HOUR) }).returning();
  return p!;
};
const status = async (id: string) => (await db().select().from(schema.payments).where(eq(schema.payments.id, id)))[0]!;

describe("email for each new payment", () => {
  it("a submitted payment starts the email, which has the payment and the link, not the customers", async () => {
    await makeUser(A, "male"); await makeUser(B, "female");
    const m = await makeMatch(A, B, "both_interested");
    const r = await submitPayment(A, m.id, "01712345678", "abcd123456");
    expect(r.ok).toBe(true);
    const ev = sentEvents().find((e) => e.name === "payment/submitted")!;
    expect(ev.data.paymentId).toBe(r.ok && r.paymentId);
    expect(await emailNewPayment(String(ev.data.paymentId))).toBe("sent");
    const [mail] = sentEmails;
    expect(mail!.to).toEqual(["r404.dev@gmail.com"]);
    expect(mail!.subject).toContain("ABCD123456");
    expect(mail!.text).toContain("৳297");
    expect(mail!.text).toContain("/admin/payments");
    expect(mail!.text).toContain("6 ঘণ্টা");
    for (const secret of [A, B, "টেস্ট", "01712345678"]) expect(JSON.stringify(mail)).not.toContain(secret);
  });
  it("goes to the addresses in the settings, and is skipped without them or without a mail server", async () => {
    const p = await paid();
    await setSetting("payment_alert_emails", ["a@x.com", "b@x.com"]);
    await emailNewPayment(p.id);
    expect(sentEmails[0]!.to).toEqual(["a@x.com", "b@x.com"]);
    await setSetting("payment_alert_emails", []);
    expect(await emailNewPayment(p.id)).toBe("no_recipients");
  });
});

describe("approving payments nobody checked", () => {
  it("after 6 hours, as if verified, which releases the number; not before", async () => {
    const old = await paid("both_interested", 7);
    const fresh = await paid("both_interested", 5, C, B);
    expect(await autoApprovePayments()).toEqual([old.id]);
    expect(await status(old.id)).toMatchObject({ status: "verified", verifiedBy: "auto" });
    expect(await status(fresh.id)).toMatchObject({ status: "pending" });
    expect(sentEvents().some((e) => e.name === "payment/verified" && e.data.paymentId === old.id)).toBe(true);
    expect(await autoApprovePayments()).toEqual([]); // never twice
  });
  it("leaves what the admin decided, closed matches, and everything when turned off", async () => {
    const rejected = await paid("both_interested", 8);
    await db().update(schema.payments).set({ status: "rejected" }).where(eq(schema.payments.id, rejected.id));
    const closed = await paid("declined", 8, C, B);
    expect(await autoApprovePayments()).toEqual([]);
    expect((await status(closed.id)).status).toBe("pending");
    await db().delete(schema.payments);
    const old = await paid("both_interested", 30, A, C);
    await setSetting("payment_auto_approve_hours", 0);
    expect(await autoApprovePayments()).toEqual([]);
    await setSetting("payment_auto_approve_hours", 24);
    expect(await autoApprovePayments()).toEqual([old.id]);
  });
});

describe("sending through Resend", () => {
  const withEnv = async (vars: Record<string, string | undefined>, fn: () => Promise<void>) => {
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    try { await fn(); } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      vi.unstubAllGlobals();
    }
  };
  it("posts the email with the key, from the configured sender or Resend's test one", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(JSON.stringify({ id: "e1" }), { status: 200 }); }));
    await withEnv({ EMAIL_TRANSPORT: undefined, RESEND_API_KEY: "re_test", EMAIL_FROM: "" }, async () => {
      expect(await sendEmail({ to: ["a@x.com"], subject: "s", text: "t" })).toBe("sent");
      process.env.EMAIL_FROM = "BiyeShadi <alerts@biye.live>";
      await sendEmail({ to: ["a@x.com", "b@x.com"], subject: "s2", text: "t2" });
    });
    expect(calls[0]!.url).toBe("https://api.resend.com/emails");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer re_test");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ from: "BiyeShadi <onboarding@resend.dev>", to: ["a@x.com"], subject: "s", text: "t" });
    expect(JSON.parse(String(calls[1]!.init.body))).toMatchObject({ from: "BiyeShadi <alerts@biye.live>", to: ["a@x.com", "b@x.com"] });
  });
  it("a refusal is an error (so the step retries) that never shows the key; no key means skipped", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "The biye.live domain is not verified" }), { status: 403 })));
    await withEnv({ EMAIL_TRANSPORT: undefined, RESEND_API_KEY: "re_secret" }, async () => {
      const err = await sendEmail({ to: ["a@x.com"], subject: "s", text: "t" }).catch((e: Error) => e);
      expect(String(err)).toContain("not verified");
      expect(String(err)).not.toContain("re_secret");
    });
    await withEnv({ EMAIL_TRANSPORT: undefined, RESEND_API_KEY: undefined }, async () => {
      expect(await sendEmail({ to: ["a@x.com"], subject: "s", text: "t" })).toBe("not_configured");
    });
  });
});
