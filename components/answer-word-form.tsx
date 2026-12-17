import { addAnswerWordAction } from "@/app/admin/actions";
import { ActionForm } from "@/components/ui/action-form";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { meanings, type ReviewQuestion } from "@/lib/answer-review";

/** "When someone writes this, it means that". With attemptId, that customer's skipped question is answered too. */
export function AnswerWordForm({ question, word, attemptId }: { question: ReviewQuestion; word?: string; attemptId?: string }) {
  const list = meanings(question);
  if (list === null) return null;
  return (
    <ActionForm action={addAnswerWordAction} resetOnSuccess className="flex flex-col gap-2 sm:flex-row sm:items-end">
      <input type="hidden" name="question_key" value={question.key} />
      {attemptId && <input type="hidden" name="attempt_id" value={attemptId} />}
      <label className="flex flex-1 flex-col gap-1 text-sm">কেউ এটা লিখলে<Input name="word" defaultValue={word} maxLength={200} required /></label>
      <label className="flex flex-1 flex-col gap-1 text-sm">অর্থ হবে
        {list === "free"
          ? <Input name="meaning" placeholder={question.fieldType === "range" ? "যেমন 25-30" : "একটি সংখ্যা"} required />
          : <Select name="meaning" defaultValue="" required><option value="" disabled>বেছে নিন</option>{list.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}</Select>}
      </label>
      <Button>যোগ করুন</Button>
    </ActionForm>
  );
}
