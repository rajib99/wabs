import { describe, expect, it } from "vitest";
import { db, schema } from "@/lib/db";
import { findMatches, hardFilteredCandidates } from "@/lib/matching/find";
import { addRule, deleteRule, loadRules, ruleChoices, type RuleEdit, rulesEffect, storedRules, updateRule } from "@/lib/matching/rules";
import { acceptYoungerGroom, type FieldRule, fieldFit, passesMustRules, scorePair } from "@/lib/matching/score";
import { setSetting } from "@/lib/settings";
import { DEFAULT_MATCH_WEIGHTS } from "@/lib/settings-defaults";
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { executeTool } from "@/lib/conversation/tools";
import { getNextQuestion } from "@/lib/profile";
import { getSetting } from "@/lib/settings";
import { inbound, makeUser } from "./helpers";

const M = "+8801711000901";
const F = "+8801711000902";
const must: RuleEdit = { must: true, weight: 0, missingOk: true };
const points = (weight: number): RuleEdit => ({ must: false, weight, missingOk: true });
const matched = async () => (await findMatches(M)).length === 1;

describe("new kinds of rules", () => {
  const man = (a: object) => ({ gender: "male", ...a });
  const woman = (a: object) => ({ gender: "female", ...a });
  it("gap: the man's answer against the woman's, the same from either side", () => {
    const r: FieldRule = { field: "height_cm", rule: "gap", weight: 1, min: 5, max: 20, must: true };
    for (const [m, w, ok] of [[175, 160, true], [165, 160, true], [164, 160, false], [181, 160, false], [160, 175, false]] as const) {
      expect(passesMustRules([r], man({ height_cm: m }), woman({ height_cm: w })), `${m}/${w}`).toBe(ok);
      expect(passesMustRules([r], woman({ height_cm: w }), man({ height_cm: m })), `${w}/${m}`).toBe(ok);
    }
    expect(passesMustRules([r], man({}), woman({ height_cm: 160 }))).toBe(false);
    expect(passesMustRules([{ ...r, missingOk: true }], man({}), woman({ height_cm: 160 }))).toBe(true);
  });
  it("gap on a choice question goes by steps, and an answer outside the order counts as missing", () => {
    const r: FieldRule = { field: "education", rule: "gap", weight: 1, min: 0, order: ["hsc", "bachelor", "masters"] };
    expect(fieldFit(r, man({ education: "masters" }), woman({ education: "hsc" }))).toBe(1);
    expect(fieldFit(r, man({ education: "hsc" }), woman({ education: "masters" }))).toBe(0);
    expect(fieldFit({ ...r, missingOk: true }, man({ education: "other" }), woman({ education: "hsc" }))).toBe(1);
  });
  it("exclude concerns only the side it names", () => {
    const r: FieldRule = { field: "job_type", rule: "exclude", value: "unemployed", side: "male", weight: 0, must: true };
    expect(passesMustRules([r], man({ job_type: "unemployed" }), woman({ job_type: "govt" }))).toBe(false);
    expect(passesMustRules([r], man({ job_type: "govt" }), woman({ job_type: "unemployed" }))).toBe(true);
  });
  it("a must-range allows its tolerance; must and switched-off rules give no points", () => {
    const r: FieldRule = { field: "age", preference: "p", rule: "range", weight: 5, tolerance: 2, must: true };
    const a = { age: 30, p: { min: 20, max: 25 } };
    expect(passesMustRules([r], a, { age: 27, p: { min: 25, max: 35 } })).toBe(true);
    expect(passesMustRules([r], a, { age: 28, p: { min: 25, max: 35 } })).toBe(false);
    expect(scorePair([r, { field: "x", rule: "exact", weight: 9, off: true }], a, a).breakdown).toEqual([]);
  });
});

describe("editing rules", () => {
  it("the existing rules score exactly as before", async () => {
    const strip = (rules: FieldRule[]) => rules.map(({ id: _id, ...r }) => r);
    expect(strip(await loadRules())).toEqual(DEFAULT_MATCH_WEIGHTS);
    expect(new Set((await storedRules()).map((r) => r.id)).size).toBe(DEFAULT_MATCH_WEIGHTS.length);
  });
  it("an added must-rule stops a pair, and switching it off or deleting it lets them through", async () => {
    await makeUser(M, "male", { height_cm: 160 }); await makeUser(F, "female", { height_cm: 165 });
    const rule = await addRule("gap|height_cm|", { ...must, min: 1 });
    expect(await matched()).toBe(false);
    expect((await rulesEffect()).stopped.get(rule.id)).toBe(1);
    expect(await rulesEffect()).toMatchObject({ pairs: 1, passed: 0 });
    await updateRule(rule.id, { ...must, min: 1, off: true });
    expect(await rulesEffect()).toMatchObject({ pairs: 1, passed: 1 });
    await updateRule(rule.id, { ...must, min: 1 });
    await deleteRule(rule.id);
    expect(await matched()).toBe(true);
  });
  it("an added points rule changes the score, using the options of the question bank", async () => {
    await makeUser(M, "male", { income_range: "below_20k" }); await makeUser(F, "female", { income_range: "above_80k" });
    await addRule("gap|income_range|", { ...points(100), min: 0 });
    expect(await matched()).toBe(false); // 100 of 200 points
    await setSetting("match_threshold", 50);
    expect(await matched()).toBe(true);
    const [row] = await db().select().from(schema.matches);
    expect(row!.score).toBe(50);
  });
  it("excluding an answer", async () => {
    await makeUser(M, "male", { job_type: "unemployed" }); await makeUser(F, "female");
    const { id } = await addRule("exclude|job_type|unemployed", { ...must, side: "male" });
    expect(await matched()).toBe(false);
    await deleteRule(id);
    expect(await matched()).toBe(true);
  });
  it("refuses rules that make no sense or would stop matching", async () => {
    await expect(addRule("range|religion|preferred_education", must)).rejects.toThrow();
    await expect(addRule("gap|age|", must)).rejects.toThrow();
    await expect(addRule("gap|age|", { ...must, min: 5, max: 1 })).rejects.toThrow();
    await expect(addRule("exact|district|", points(0))).rejects.toThrow();
    await expect(addRule("exact|religion|", points(5))).rejects.toThrow("আগে থেকেই আছে");
    const rules = await storedRules();
    for (const r of rules.slice(1)) await deleteRule(r.id);
    await expect(deleteRule(rules[0]!.id)).rejects.toThrow("অন্তত একটি");
    await expect(updateRule(rules[0]!.id, { ...points(25), off: true })).rejects.toThrow("অন্তত একটি");
  });
  it("offers only comparisons that fit, including questions added later", async () => {
    await db().insert(schema.questions).values({ key: "preferred_height", bengaliText: "কেমন উচ্চতা চান?", fieldType: "range", order: 999 });
    const ids = ruleChoices(await db().select().from(schema.questions)).map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining(["range|height_cm|preferred_height", "list_overlap|job_type|preferred_job_type", "district_distance|district|preferred_location"]));
    expect(ids).not.toContain("list_overlap|education|preferred_job_type");
    expect(ids.some((i) => i.includes("gender"))).toBe(false);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it("a rule on a deleted question is ignored", async () => {
    await makeUser(M, "male"); await makeUser(F, "female");
    await addRule("exact|skin_color|", { ...must, missingOk: false });
    await db().delete(schema.profileAnswers);
    await db().delete(schema.questions);
    expect(await loadRules()).toEqual([]);
  });
  it("religion and the marital wish can be switched off", async () => {
    await makeUser(M, "male", { preferred_marital_status: "never_married" }); await makeUser(F, "female", { religion: "hindu", marital_status: "divorced" });
    expect(await hardFilteredCandidates(M, "male")).toHaveLength(0);
    await setSetting("match_same_religion", false);
    expect(await hardFilteredCandidates(M, "male")).toHaveLength(0);
    await setSetting("match_marital_wish", false);
    expect(await hardFilteredCandidates(M, "male")).toHaveLength(1);
  });
});

describe("the groom is older than the bride", () => {
  const pair = async (man: Record<string, unknown>, woman: Record<string, unknown>) => {
    await db().delete(schema.matches); await db().delete(schema.users);
    await makeUser(M, "male", man); await makeUser(F, "female", woman);
    return [await matched(), (await db().delete(schema.matches), (await findMatches(F)).length === 1)];
  };
  const wide = { min: 18, max: 45 };
  it("by default, whatever ranges they gave and whoever is searched for", async () => {
    expect(await pair({ age: 28 }, { age: 27 })).toEqual([true, true]);
    expect(await pair({ age: 28 }, { age: 28 })).toEqual([false, false]);
    expect(await pair({ age: 28, preferred_age_range: wide }, { age: 30, preferred_age_range: wide })).toEqual([false, false]);
  });
  it("unless one said otherwise and the other accepts that age", async () => {
    expect(await pair({ age: 28, younger_groom_ok: "yes" }, { age: 30, preferred_age_range: wide })).toEqual([true, true]);
    expect(await pair({ age: 28, preferred_age_range: wide }, { age: 30, younger_groom_ok: "yes" })).toEqual([true, true]);
    // She gave a range he is not in, or said no: his yes does not decide for her.
    expect(await pair({ age: 28, younger_groom_ok: "yes" }, { age: 30, preferred_age_range: { min: 31, max: 40 } })).toEqual([false, false]);
    expect(await pair({ age: 28, younger_groom_ok: "yes" }, { age: 30, preferred_age_range: wide, younger_groom_ok: "no" })).toEqual([false, false]);
  });
  it("wanting only older brides, or only younger grooms, is saying so; a range that just reaches past is not", () => {
    const man = (min: number, max: number) => ({ gender: "male", age: 28, preferred_age_range: { min, max } });
    const woman = (min: number, max: number) => ({ gender: "female", age: 30, preferred_age_range: { min, max } });
    expect(acceptYoungerGroom(man(29, 35), woman(25, 40))).toBe(true);
    expect(acceptYoungerGroom(woman(24, 29), man(20, 32))).toBe(true);
    expect(acceptYoungerGroom(man(22, 35), woman(25, 40))).toBe(false);
  });
  it("is an ordinary rule: the gap can be changed, and the exception or the rule switched off", async () => {
    const id = (await storedRules()).find((r) => r.rule === "gap" && r.field === "age")!.id;
    const his = { age: 28, younger_groom_ok: "yes" }, hers = { age: 30, preferred_age_range: wide };
    await updateRule(id, { ...must, min: 1, unlessAgreed: false });
    expect(await pair(his, hers)).toEqual([false, false]);
    await updateRule(id, { ...must, min: 3, max: 10, unlessAgreed: true });
    expect(await pair({ age: 28 }, { age: 26 })).toEqual([false, false]);
    expect(await pair({ age: 40 }, { age: 26 })).toEqual([false, false]);
    await updateRule(id, { ...must, min: 1, off: true });
    expect(await pair({ age: 28 }, { age: 30 })).toEqual([true, true]);
  });
  it("is never asked about; what they say is saved, a guess is not", async () => {
    await makeUser(M, "male", {}, { profileComplete: false });
    await db().execute(sql`DELETE FROM profile_answers WHERE question_key = 'partner_expectation'`);
    expect((await getNextQuestion(M))!.key).not.toBe("younger_groom_ok");
    const turn = { phone: M, messageId: (await inbound(M, "x")).id, userText: "", profileChanged: false, profileCompleted: false, ended: null, photoAsked: false };
    const save = (source: string, confidence = 0.95) => executeTool("save_answer", { question_key: "younger_groom_ok", value: "yes", source, confidence }, turn);
    expect(await save("inferred")).toMatchObject({ ok: false });
    expect(await save("volunteered", 0.6)).toMatchObject({ ok: false });
    expect(await save("volunteered")).toMatchObject({ ok: true, stored: true });
  });
  it("the migration adds the same rule and question to a running service, once, and keeps edited rules", async () => {
    const run = async () => { for (const st of readFileSync("drizzle/0019_groom_older.sql", "utf8").split("--> statement-breakpoint")) await db().execute(sql.raw(st)); };
    const question = async () => (await db().select().from(schema.questions)).filter((q) => q.key === "younger_groom_ok").map((q) => ({ ...q, order: 0 }));
    const seeded = await question();
    await db().execute(sql`DELETE FROM questions WHERE key = 'younger_groom_ok'`);
    await setSetting("match_weights", DEFAULT_MATCH_WEIGHTS.slice(0, 6));
    await run(); await run();
    expect(await question()).toEqual(seeded);
    expect(await getSetting("match_weights")).toEqual(DEFAULT_MATCH_WEIGHTS);
    const edited = [{ field: "age", rule: "gap", weight: 0, must: true, min: 5, max: 9, id: "x" }];
    await setSetting("match_weights", edited);
    await run();
    expect(await getSetting("match_weights")).toEqual(edited);
  });
});
