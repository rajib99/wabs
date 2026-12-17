import { asc } from "drizzle-orm";
import { AnswerWordForm } from "@/components/answer-word-form";
import { ActionForm } from "@/components/ui/action-form";
import { Button } from "@/components/ui/button";
import { Badge, Card, PageTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { requireRole } from "@/lib/admin-auth";
import { meaningLabel, meanings, WHATSAPP_QUESTION } from "@/lib/answer-review";
import { db, schema } from "@/lib/db";
import { getSetting } from "@/lib/settings";
import { loadAnswerWords } from "@/lib/unclear";
import { removeAnswerWordAction, saveMaxAsksAction } from "../actions";

export const dynamic = "force-dynamic";

export default async function WordsPage() {
  await requireRole("owner");
  const [bank, words, maxAsks] = await Promise.all([
    db().select().from(schema.questions).orderBy(asc(schema.questions.order)), loadAnswerWords(), getSetting<number>("max_question_asks"),
  ]);
  const list = [...bank, WHATSAPP_QUESTION].filter((q) => meanings(q) !== null);
  return (
    <>
      <PageTitle>একই অর্থের শব্দ</PageTitle>
      <p className="text-sm text-muted-foreground">
        অনেকে একই উত্তর ভিন্নভাবে লেখেন, যেমন &quot;unmarid&quot; বা &quot;biye hoyni&quot; মানে অবিবাহিত। এখানে যোগ করলে BS সঙ্গে সঙ্গে বুঝবে।
        ছোট-বড় হাতের অক্ষর ও যতিচিহ্ন আলাদা করে লিখতে হবে না। যেসব প্রশ্নে যেকোনো লেখা উত্তরই নেওয়া হয় (যেমন নাম), সেগুলো এখানে নেই।
      </p>
      <Card>
        <ActionForm action={saveMaxAsksAction} className="flex items-end gap-2">
          <label className="flex flex-col gap-1 text-sm">একই প্রশ্ন সর্বোচ্চ কতবার জিজ্ঞেস করবে<Input type="number" name="max_question_asks" min="1" max="10" defaultValue={maxAsks} required /></label>
          <Button>সংরক্ষণ</Button>
        </ActionForm>
      </Card>
      {list.map((q) => (
        <Card key={q.key} className="p-3">
          <details>
            <summary className="cursor-pointer">{q.bengaliText} {!!words[q.key]?.length && <Badge>{words[q.key]!.length}</Badge>}</summary>
            <div className="mt-3 flex flex-col gap-3">
              {!!words[q.key]?.length && (
                <ul className="flex flex-col gap-2 text-sm">
                  {words[q.key]!.map((w) => (
                    <li key={w.word} className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 break-words">{w.word} = <strong>{meaningLabel(q, w.value)}</strong></span>
                      <ActionForm action={removeAnswerWordAction}>
                        <input type="hidden" name="question_key" value={q.key} /><input type="hidden" name="word" value={w.word} />
                        <Button variant="outline" aria-label={`${w.word} মুছুন`}>মুছুন</Button>
                      </ActionForm>
                    </li>
                  ))}
                </ul>
              )}
              <AnswerWordForm question={q} />
            </div>
          </details>
        </Card>
      ))}
    </>
  );
}
