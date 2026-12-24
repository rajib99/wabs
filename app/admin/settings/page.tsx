import { ActionForm } from "@/components/ui/action-form";
import { Button } from "@/components/ui/button";
import { Card, PageTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { requireRole } from "@/lib/admin-auth";
import { env } from "@/lib/env";
import { getSetting } from "@/lib/settings";
import { saveSettingsAction } from "../actions";

export const dynamic = "force-dynamic";

const hours = (s: number) => Math.round((s / 3600) * 1000) / 1000;

export default async function SettingsPage() {
  await requireRole("owner");
  const [resp, payWait, followup, autoApprove, voiceEnabled, payAutoHours, alertEmails] = await Promise.all([
    getSetting<number>("match_response_timeout_seconds"), getSetting<number>("payment_timeout_seconds"), getSetting<number>("call_followup_seconds"),
    getSetting<boolean>("auto_approve_numbers"), getSetting<boolean>("voice_enabled"), getSetting<number>("payment_auto_approve_hours"),
    getSetting<string[]>("payment_alert_emails"),
  ]);
  const mailReady = !!env.resend();
  const num = (name: string, label: string, value: number, step = "1") => (
    <label className="flex flex-col gap-1 text-sm">{label}<Input type="number" name={name} defaultValue={value} step={step} min="0" required /></label>
  );
  return (
    <>
      <PageTitle>সেটিংস</PageTitle>
      <ActionForm action={saveSettingsAction} className="flex flex-col gap-4">
        <Card className="flex flex-col gap-3">
          <h2 className="font-medium">সময়সীমা (ঘণ্টা)</h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {num("match_response_hours", "প্রস্তাবে সাড়া দেওয়ার সময়", hours(resp), "any")}
            {num("payment_hours", "দুই পক্ষ আগ্রহী হওয়ার পর পেমেন্টের সময়", hours(payWait), "any")}
            {num("call_followup_hours", "নম্বর পাঠানোর কত পরে খোঁজ নেওয়া হবে", hours(followup), "any")}
          </div>
        </Card>
        <Card className="flex flex-col gap-3">
          <h2 className="font-medium">পেমেন্ট</h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {num("payment_auto_approve_hours", "যাচাই না করলে কত ঘণ্টা পরে নিজে থেকেই অনুমোদন (০ = বন্ধ)", payAutoHours, "any")}
            <label className="flex flex-col gap-1 text-sm">নতুন পেমেন্টের ইমেইল যাবে (কমা দিয়ে একাধিক)
              <Input type="text" name="payment_alert_emails" defaultValue={alertEmails.join(", ")} placeholder="name@example.com" />
            </label>
          </div>
          <p className="text-sm text-muted-foreground">নিজে থেকে অনুমোদন হলে গ্রাহক সঙ্গে সঙ্গে অন্য পক্ষের নম্বর পেয়ে যান, টাকা আসুক বা না আসুক। তাই সময়ের মধ্যে bKash মিলিয়ে দেখুন।</p>
          {!mailReady && <p className="text-sm text-destructive">সার্ভারে RESEND_API_KEY সেট করা নেই, তাই এখন কোনো ইমেইল যাবে না।</p>}
        </Card>
        <Card className="flex flex-col gap-3">
          <h2 className="font-medium">ফোন নম্বর</h2>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="auto_approve_numbers" defaultChecked={autoApprove} />লিখে দেওয়া নম্বর নিজে থেকেই অনুমোদন হবে
          </label>
          <p className="text-sm text-muted-foreground">বন্ধ করলে নতুন নম্বর ইনবক্সে আসবে এবং ফোন করে যাচাই না করা পর্যন্ত প্রস্তাব খোঁজা শুরু হবে না।</p>
        </Card>
        <Card className="flex flex-col gap-3">
          <h2 className="font-medium">ভয়েস মেসেজ</h2>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="voice_enabled" defaultChecked={voiceEnabled} />ভয়েস মেসেজ লেখায় রূপান্তর করে বুঝবে
          </label>
          <p className="text-sm text-muted-foreground">বন্ধ থাকলে BS লিখে পাঠাতে বলে, কোনো খরচ নেই। চালু করতে সার্ভারে Groq কী লাগবে।</p>
        </Card>
        <Button className="self-start">সংরক্ষণ</Button>
      </ActionForm>
    </>
  );
}
