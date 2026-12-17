import { asc } from "drizzle-orm";
import { ActionForm } from "@/components/ui/action-form";
import { Button } from "@/components/ui/button";
import { Badge, Card, PageTitle } from "@/components/ui/card";
import { Input, Select } from "@/components/ui/input";
import { requireRole } from "@/lib/admin-auth";
import { db, schema } from "@/lib/db";
import { describeRule, ruleChoices, type RuleKind, rulesEffect, storedRules, type StoredRule } from "@/lib/matching/rules";
import { getSetting } from "@/lib/settings";
import { addRuleAction, deleteRuleAction, saveRuleBasicsAction, updateRuleAction } from "../actions";
import { ThresholdSlider } from "./threshold";

export const dynamic = "force-dynamic";

const KINDS: { kind: RuleKind; title: string; help: string }[] = [
  { kind: "wish", title: "পছন্দের সঙ্গে মিল", help: "একজনের উত্তর অন্যজনের পছন্দের সঙ্গে মেলে কিনা, দুই দিক থেকেই দেখা হয়।" },
  { kind: "gap", title: "পাত্র ও পাত্রীর পার্থক্য", help: "পাত্রের উত্তর থেকে পাত্রীরটি বাদ দিলে কত থাকে। যেমন উচ্চতা কমপক্ষে ৫, বা বয়স কমপক্ষে ১ ও সর্বোচ্চ ১০। \"কাছাকাছি\" বোঝাতে -৫ ও ৫ দিন। আয় বা শিক্ষার মতো প্রশ্নে ১ মানে এক ধাপ।" },
  { kind: "exact", title: "একই উত্তর", help: "দুজনের উত্তর হুবহু এক হতে হবে।" },
  { kind: "exclude", title: "কাউকে বাদ দেওয়া", help: "যার উত্তর এটি, তিনি কোনো প্রস্তাবে থাকবেন না। সাবধানে ব্যবহার করুন: তাঁকে কেউ এটা জানায় না।" },
];

const number = (name: string, label: string, value?: number | null, props: { min?: string; required?: boolean } = {}) => (
  <label className="flex flex-col gap-1 text-sm">{label}<Input type="number" name={name} defaultValue={value ?? undefined} step="any" {...props} /></label>
);

function RuleFields({ kind, rule }: { kind: RuleKind; rule?: StoredRule }) {
  if (kind === "exclude") return <input type="hidden" name="mode" value="must" />;
  return (
    <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
        <label className="flex flex-col gap-1 text-sm">ধরন
          <Select name="mode" defaultValue={rule?.must ? "must" : "points"}><option value="points">পয়েন্ট দেবে</option><option value="must">অবশ্যই মিলতে হবে</option></Select>
        </label>
        {number("weight", "পয়েন্ট (অবশ্যই হলে লাগবে না)", rule?.weight ?? 10, { min: "0" })}
        {kind === "gap" && <>{number("min", "পার্থক্য কমপক্ষে", rule?.min)}{number("max", "পার্থক্য সর্বোচ্চ", rule?.max)}</>}
        {(rule ? rule.rule === "range" : kind === "wish") && number("tolerance", rule ? "পছন্দের বাইরে কত পর্যন্ত চলবে" : "বাইরে কত পর্যন্ত চলবে (শুধু বয়সের মতো সংখ্যায়)", rule?.tolerance ?? 0, { min: "0" })}
      </div>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="missing_ok" defaultChecked={rule ? !!rule.missingOk : true} />কেউ প্রশ্নটির উত্তর না দিলে মিলেছে ধরা হবে</label>
      {rule?.rule === "gap" && rule.field === "age" && (
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="unless_agreed" defaultChecked={!!rule.unlessAgreed} />গ্রাহক নিজে বললে পাত্রের বয়স সমান বা কম হলেও চলবে (অন্য পক্ষেরও আপত্তি না থাকলে)</label>
      )}
    </>
  );
}

export default async function RulesPage() {
  await requireRole("owner");
  const [rules, bank, effect, threshold, limit, maxOpen, minAge, sameReligion, maritalWish] = await Promise.all([
    storedRules(), db().select().from(schema.questions).orderBy(asc(schema.questions.order)), rulesEffect(),
    getSetting<number>("match_threshold"), getSetting<number>("daily_intro_limit"), getSetting<number>("max_open_matches"),
    getSetting<{ male: number; female: number }>("min_match_age"), getSetting<boolean>("match_same_religion"), getSetting<boolean>("match_marital_wish"),
  ]);
  const choices = ruleChoices(bank);
  const total = rules.filter((r) => !r.must && !r.off).reduce((sum, r) => sum + r.weight, 0);
  const kindOf = (r: StoredRule): RuleKind => (r.rule === "exact" || r.rule === "gap" || r.rule === "exclude" ? r.rule : "wish");
  const known = new Set(bank.map((q) => q.key));
  const sections: [string, StoredRule[]][] = [["অবশ্যই মিলতে হবে", rules.filter((r) => r.must)], [`পয়েন্টের নিয়ম (মোট ${total})`, rules.filter((r) => !r.must)]];
  return (
    <>
      <PageTitle>ম্যাচিং নিয়ম</PageTitle>
      <p className="text-sm text-muted-foreground">
        প্রথমে &quot;অবশ্যই&quot; নিয়মগুলো দেখা হয়, তারপর পয়েন্ট যোগ করে ১০০-তে স্কোর হয়। বদল করলে পরের খোঁজা থেকে কাজ করে; আগে পাঠানো প্রস্তাব বদলায় না।
      </p>
      <Card className={effect.pairs > 0 && effect.passed === 0 ? "border-destructive" : ""}>
        এখনকার {effect.pairs} জোড়া পাত্র-পাত্রীর মধ্যে <strong>{effect.passed}</strong> জোড়া নিচের নিয়ম ও ন্যূনতম স্কোর পার হয়।
        <p className="text-sm text-muted-foreground">ধর্ম, বৈবাহিক পছন্দ, বয়সসীমা ও গ্রাহকের নিজের কঠিন শর্ত এই হিসাবে ধরা হয়নি, তাই আসল সংখ্যা আরও কম।</p>
      </Card>

      <ActionForm action={saveRuleBasicsAction} className="flex flex-col gap-4">
        <Card className="flex flex-col gap-3">
          <h2 className="font-medium">মূল নিয়ম</h2>
          <ThresholdSlider initial={threshold} />
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {number("daily_intro_limit", "দিনে একজনের সর্বোচ্চ নতুন প্রস্তাব", limit, { min: "0", required: true })}
            {number("max_open_matches", "একজনের একসাথে চলমান প্রস্তাব", maxOpen, { min: "1", required: true })}
            {number("min_age_male", "পাত্রের ন্যূনতম বয়স", minAge.male, { min: "18", required: true })}
            {number("min_age_female", "পাত্রীর ন্যূনতম বয়স", minAge.female, { min: "18", required: true })}
          </div>
          <p className="text-sm text-muted-foreground">বাল্যবিবাহ নিরোধ আইন ২০১৭ অনুযায়ী পুরুষ ২১, নারী ১৮। আইনি পরামর্শ ছাড়া কমাবেন না।</p>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="match_same_religion" defaultChecked={sameReligion} />দুজনের ধর্ম একই হতে হবে</label>
          <p className="text-sm text-muted-foreground">বন্ধ করলে BS-এর নির্দেশনাও বদলান (&quot;বার্তা ও মূল্য&quot; পাতায়, ১৪ নম্বর নিয়ম): সেখানে বলা আছে প্রস্তাব সবসময় একই ধর্মের।</p>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="match_marital_wish" defaultChecked={maritalWish} />&quot;শুধু বিবাহিত / শুধু অবিবাহিত / দুটোই&quot; উত্তর মিলতে হবে</label>
          <Button className="self-start">সংরক্ষণ</Button>
        </Card>
      </ActionForm>

      <Card>
        <h2 className="mb-1 font-medium">সবসময় চালু (বদলানো যায় না)</h2>
        <ul className="list-disc pl-5 text-sm">
          <li>একজন পাত্র, একজন পাত্রী</li><li>দুজনেরই প্রোফাইল সম্পূর্ণ ও ফোন নম্বর অনুমোদিত</li><li>কেউ ব্লক বা বিরতিতে নেই</li>
          <li>এই দুজনের আগে কখনো প্রস্তাব হয়নি</li><li>গ্রাহকের নিজের কঠিন শর্ত, যেমন &quot;শুধু সরকারি চাকরি&quot;</li>
        </ul>
      </Card>

      {sections.map(([title, list]) => (
        <section key={title} className="flex flex-col gap-2">
          <h2 className="font-medium">{title}</h2>
          {!list.length && <p className="text-sm text-muted-foreground">এখনো কোনো নিয়ম নেই।</p>}
          {list.map((r) => (
            <Card key={r.id} className="p-3">
              <details>
                <summary className="cursor-pointer">
                  {describeRule(r, bank)}{" "}
                  {r.off ? <Badge>বন্ধ</Badge> : r.must ? <Badge>{effect.stopped.get(r.id) ?? 0} জোড়া বাদ</Badge> : <Badge>{r.weight} পয়েন্ট</Badge>}
                  {(!known.has(r.field) || (r.preference && !known.has(r.preference))) && <Badge>প্রশ্নটি আর নেই, তাই কাজ করছে না</Badge>}
                </summary>
                <ActionForm action={updateRuleAction} className="mt-3 flex flex-col gap-3">
                  <input type="hidden" name="id" value={r.id} />
                  <RuleFields kind={kindOf(r)} rule={r} />
                  <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={!r.off} />চালু</label>
                  <Button className="self-start">সংরক্ষণ</Button>
                </ActionForm>
                <ActionForm action={deleteRuleAction} className="mt-2"><input type="hidden" name="id" value={r.id} /><Button variant="destructive">মুছুন</Button></ActionForm>
              </details>
            </Card>
          ))}
        </section>
      ))}

      <section className="flex flex-col gap-2">
        <h2 className="font-medium">নতুন নিয়ম যোগ করুন</h2>
        {KINDS.map(({ kind, title, help }) => (
          <Card key={kind} className="p-3">
            <details>
              <summary className="cursor-pointer">{title}</summary>
              <p className="mt-2 text-sm text-muted-foreground">{help}</p>
              <ActionForm action={addRuleAction} resetOnSuccess className="mt-3 flex flex-col gap-3">
                <label className="flex flex-col gap-1 text-sm">কোন তথ্য
                  <Select name="choice" defaultValue="" required><option value="" disabled>বেছে নিন</option>
                    {choices.filter((c) => c.kind === kind).map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}</Select>
                </label>
                {kind === "exclude" && (
                  <label className="flex flex-col gap-1 text-sm">কার ক্ষেত্রে
                    <Select name="side" defaultValue="any"><option value="any">পাত্র ও পাত্রী দুজনই</option><option value="male">শুধু পাত্র</option><option value="female">শুধু পাত্রী</option></Select>
                  </label>
                )}
                <RuleFields kind={kind} />
                <Button className="self-start">যোগ করুন</Button>
              </ActionForm>
            </details>
          </Card>
        ))}
      </section>
    </>
  );
}
