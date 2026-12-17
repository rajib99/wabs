import { asc, desc, eq } from "drizzle-orm";
import Link from "next/link";
import { AnswerWordForm } from "@/components/answer-word-form";
import { ActionForm } from "@/components/ui/action-form";
import { Button } from "@/components/ui/button";
import { Badge, Card, PageTitle } from "@/components/ui/card";
import { requireRole } from "@/lib/admin-auth";
import { CHAT_QUESTIONS } from "@/lib/chat-questions";
import { db, schema } from "@/lib/db";
import { dismissUnclearAction } from "../actions";

export const dynamic = "force-dynamic";

/** Nobody can be matched while one of these is missing. */
const NEEDED_TO_MATCH = ["gender", "age", "religion"];

export default async function UnclearPage() {
  await requireRole("owner");
  const { questionAttempts: attempts, users, questions } = schema;
  const [rows, bank] = await Promise.all([
    db().select({ attempt: attempts, name: users.name }).from(attempts).innerJoin(users, eq(users.phone, attempts.phone))
      .where(eq(attempts.status, "skipped")).orderBy(desc(attempts.skippedAt)).limit(300),
    db().select().from(questions).orderBy(asc(questions.order)),
  ]);
  const byKey = new Map([...bank, ...CHAT_QUESTIONS].map((q) => [q.key, q]));
  const groups = [...new Set([...byKey.keys(), ...rows.map((r) => r.attempt.questionKey)])]
    .map((key) => ({ key, question: byKey.get(key), rows: rows.filter((r) => r.attempt.questionKey === key) })).filter((g) => g.rows.length);
  return (
    <>
      <PageTitle>না বোঝা উত্তর</PageTitle>
      <p className="text-sm text-muted-foreground">
        BS কয়েকবার জিজ্ঞেস করেও যে উত্তর বোঝেনি, সেই প্রশ্ন বাদ দিয়ে পরেরটিতে গেছে। উত্তরটির অর্থ বেছে দিলে এই গ্রাহকের প্রোফাইলে তা বসে যাবে, আর পরে কেউ একই কথা লিখলে BS বুঝবে।
        সব শব্দ দেখুন <Link href="/admin/words" className="underline">একই অর্থের শব্দ</Link> পাতায়।
      </p>
      {!groups.length && <Card>এখন এমন কোনো উত্তর নেই।</Card>}
      {groups.map(({ key, question, rows: list }) => (
        <section key={key} className="flex flex-col gap-2">
          <h2 className="font-medium">{question?.bengaliText ?? list[0]!.attempt.questionText} <Badge>{list.length}</Badge></h2>
          {list.map(({ attempt: a, name }) => (
            <Card key={a.id} className="flex flex-col gap-3 p-3">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <Link href={`/admin/users/${encodeURIComponent(a.phone)}`} className="break-all underline">{name ?? a.phone}</Link>
                <span className="text-muted-foreground">{a.skippedAt?.toLocaleString("en-GB", { timeZone: "Asia/Dhaka" })}</span>
                {NEEDED_TO_MATCH.includes(key) && <Badge>এই তথ্য ছাড়া প্রস্তাব পাবে না</Badge>}
              </div>
              {a.replies.length
                ? <ol className="list-decimal pl-5 text-sm">{a.replies.map((r) => <li key={r.messageId} className="break-words">{r.text}</li>)}</ol>
                : <p className="text-sm text-muted-foreground">প্রশ্নটির কোনো উত্তর দেননি।</p>}
              {key.startsWith("photo_") && <p className="text-sm text-muted-foreground">ছবির অনুমতি গ্রাহক নিজে ছাড়া কেউ দিতে পারেন না। শব্দ যোগ করলে তা পরের উত্তর থেকে কাজ করবে।</p>}
              {question && <AnswerWordForm question={question} word={a.replies.at(-1)?.text.slice(0, 200)} attemptId={a.id} />}
              <ActionForm action={dismissUnclearAction}>
                <input type="hidden" name="id" value={a.id} />
                <Button variant="outline">তালিকা থেকে সরান</Button>
              </ActionForm>
            </Card>
          ))}
        </section>
      ))}
    </>
  );
}
