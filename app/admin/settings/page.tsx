import { ActionForm } from "@/components/ui/action-form";
import { Button } from "@/components/ui/button";
import { Card, PageTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { requireRole } from "@/lib/admin-auth";
import type { FieldRule } from "@/lib/matching/score";
import { getSetting } from "@/lib/settings";
import { saveMatchingSettingsAction } from "../actions";
import { ThresholdSlider } from "./threshold";

export const dynamic = "force-dynamic";

const hours = (s: number) => Math.round((s / 3600) * 1000) / 1000;

export default async function SettingsPage() {
  await requireRole("owner");
  const [threshold, limit, maxOpen, weights, resp, payWait, followup, minAge, autoApprove, voiceEnabled] = await Promise.all([
    getSetting<number>("match_threshold"), getSetting<number>("daily_intro_limit"), getSetting<number>("max_open_matches"), getSetting<FieldRule[]>("match_weights"),
    getSetting<number>("match_response_timeout_seconds"), getSetting<number>("payment_timeout_seconds"), getSetting<number>("call_followup_seconds"),
    getSetting<{ male: number; female: number }>("min_match_age"), getSetting<boolean>("auto_approve_numbers"), getSetting<boolean>("voice_enabled"),
  ]);
  const num = (name: string, label: string, value: number, step = "1") => (
    <label className="flex flex-col gap-1 text-sm">{label}<Input type="number" name={name} defaultValue={value} step={step} min="0" required /></label>
  );
  return (
    <>
      <PageTitle>ম্যাচিং সেটিংস</PageTitle>
      <ActionForm action={saveMatchingSettingsAction} className="flex flex-col gap-4">
        <Card className="flex flex-col gap-3">
          <ThresholdSlider initial={threshold} />
          {num("daily_intro_limit", "প্রতিদিন একজনের জন্য সর্বোচ্চ নতুন প্রস্তাব", limit)}
          {num("max_open_matches", "একসাথে চলমান প্রস্তাব (একজনের জন্য)", maxOpen)}
        </Card>
        <Card className="flex flex-col gap-3">
          <h2 className="font-medium">ক্ষেত্রের ওজন</h2>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {weights.map((w) => <div key={w.field}>{num(`weight_${w.field}`, `${w.field} (${w.rule})`, w.weight, "any")}</div>)}
          </div>
        </Card>
        <Card className="flex flex-col gap-3">
          <h2 className="font-medium">সময়সীমা (ঘণ্টা)</h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {num("match_response_hours", "প্রস্তাবে সাড়া দেওয়ার সময়", hours(resp), "any")}
            {num("payment_hours", "দুই পক্ষ আগ্রহী হওয়ার পর পেমেন্টের সময়", hours(payWait), "any")}
            {num("call_followup_hours", "নম্বর পাঠানোর কত পরে খোঁজ নেওয়া হবে", hours(followup), "any")}
          </div>
        </Card>
        <Card className="flex flex-col gap-3">
          <h2 className="font-medium">ম্যাচের ন্যূনতম বয়স</h2>
          <p className="text-sm text-muted-foreground">বাল্যবিবাহ নিরোধ আইন ২০১৭ অনুযায়ী পুরুষ ২১, নারী ১৮। আইনি পরামর্শ ছাড়া কমাবেন না।</p>
          <div className="grid grid-cols-2 gap-3">
            {num("min_age_male", "পুরুষ", minAge.male)}
            {num("min_age_female", "নারী", minAge.female)}
          </div>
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
