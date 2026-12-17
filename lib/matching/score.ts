import { districtDivision } from "./districts";

export type FieldRule = {
  field: string;
  preference?: string;
  /**
   * exact: same answer. range / list_overlap / district_distance: the candidate's answer fits the seeker's preference.
   * gap: the man's answer minus the woman's lies between min and max. exclude: nobody (of `side`) with this answer.
   */
  rule: "exact" | "range" | "list_overlap" | "district_distance" | "gap" | "exclude";
  weight: number;
  tolerance?: number;
  id?: string;
  /** A pair that breaks it is never proposed. It then gives no points. */
  must?: boolean;
  off?: boolean;
  /** Someone who has not answered counts as a fit. Without it, as no fit. */
  missingOk?: boolean;
  min?: number | null;
  max?: number | null;
  /** gap on age: a groom who is not older is still fine when the two accept it themselves (see acceptYoungerGroom). */
  unlessAgreed?: boolean;
  side?: "male" | "female" | "any";
  value?: string;
  /** gap on a choice question: its options from lowest to highest. Filled in from the question bank when rules are loaded. */
  order?: string[];
};

export type Answers = Record<string, unknown>;
export type BreakdownEntry = { field: string; weight: number; a_to_b: number; b_to_a: number; points: number };

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v == null ? [] : [String(v)]);

export const YOUNGER_GROOM_KEY = "younger_groom_ok";

/**
 * Do both accept a groom who is not older than the bride? At least one must have said so: in words, or by wanting only
 * partners on that side of their own age. The other must have said so too, or have this very age inside the range they
 * gave. A plain "no" always wins, and a range that merely reaches past their own age is not "saying so".
 */
export function acceptYoungerGroom(a: Answers, b: Answers): boolean {
  const range = (x: Answers) => x.preferred_age_range as { min: number; max: number } | undefined;
  const saidSo = (x: Answers) => {
    if (x[YOUNGER_GROOM_KEY] != null) return x[YOUNGER_GROOM_KEY] === "yes";
    const r = range(x);
    return !!r && (x.gender === "male" ? r.min >= Number(x.age) : r.max <= Number(x.age));
  };
  const accepts = (x: Answers, partner: Answers) => {
    const r = range(x);
    return saidSo(x) || (x[YOUNGER_GROOM_KEY] !== "no" && !!r && Number(partner.age) >= r.min && Number(partner.age) <= r.max);
  };
  return (saidSo(a) || saidSo(b)) && accepts(a, b) && accepts(b, a);
}

/** How well `candidate` fits what `seeker` wants on one field, from 0 to 1. No stated preference counts as a full fit. */
export function fieldFit(rule: FieldRule, seeker: Answers, candidate: Answers): number {
  const have = candidate[rule.field];
  const want = rule.preference ? seeker[rule.preference] : seeker[rule.field];
  if (rule.rule === "exclude") {
    const concerned = !rule.side || rule.side === "any" || candidate.gender === rule.side;
    return concerned && asList(have).includes(String(rule.value)) ? 0 : 1;
  }
  if (rule.missingOk && (have == null || want == null)) return 1;
  if (rule.rule === "exact") {
    return want != null && have != null && String(want) === String(have) ? 1 : 0;
  }
  if (rule.rule === "gap") {
    const rank = (v: unknown) => (v == null ? NaN : rule.order ? (rule.order.includes(String(v)) ? rule.order.indexOf(String(v)) : NaN) : Number(v));
    const diff = seeker.gender === "male" ? rank(want) - rank(have) : rank(have) - rank(want);
    if (!Number.isFinite(diff)) return rule.missingOk ? 1 : 0; // e.g. "other", which has no place in the order
    if (rule.unlessAgreed && diff < (rule.min ?? -Infinity)) return acceptYoungerGroom(seeker, candidate) ? 1 : 0;
    return diff >= (rule.min ?? -Infinity) && diff <= (rule.max ?? Infinity) ? 1 : 0;
  }
  if (want == null) return rule.rule === "district_distance" ? districtFit([String(seeker[rule.field] ?? "")], have) : 1;
  if (have == null) return 0;
  switch (rule.rule) {
    case "range": {
      const { min, max } = want as { min: number; max: number };
      const n = Number(have);
      if (n >= min && n <= max) return 1;
      const tolerance = rule.tolerance ?? 0;
      const gap = n < min ? min - n : n - max;
      return tolerance > 0 && gap < tolerance ? 1 - gap / tolerance : 0;
    }
    case "list_overlap": {
      const list = asList(want);
      return list.includes("any") || list.length === 0 || asList(have).some((h) => list.includes(h)) ? 1 : 0;
    }
    case "district_distance":
      return districtFit(asList(want), have);
  }
}

function districtFit(wanted: string[], have: unknown): number {
  const district = String(have ?? "");
  const division = districtDivision(district);
  if (wanted.includes("any") || wanted.length === 0) return 1;
  if (wanted.includes(district) || (division && wanted.includes(`div:${division}`))) return 1;
  // Same division as a wanted district is close, not identical.
  return division && wanted.some((w) => districtDivision(w) === division) ? 0.6 : 0;
}

/** Every must-rule holds in both directions. For a range, the tolerance widens what is allowed. */
export function passesMustRules(rules: FieldRule[], a: Answers, b: Answers): boolean {
  return rules.filter((r) => r.must && !r.off).every((r) => [[a, b], [b, a]].every(([seeker, candidate]) => {
    const want = r.preference ? (seeker![r.preference] as { min: number; max: number } | undefined) : undefined;
    if (r.rule !== "range" || !want || !r.preference) return fieldFit(r, seeker!, candidate!) === 1;
    const t = r.tolerance ?? 0;
    return fieldFit(r, { ...seeker, [r.preference]: { min: want.min - t, max: want.max + t } }, candidate!) === 1;
  }));
}

/** Weighted two-way score from 0 to 100, with the per-field breakdown stored on the match. */
export function scorePair(all: FieldRule[], a: Answers, b: Answers): { score: number; breakdown: BreakdownEntry[] } {
  const rules = all.filter((r) => !r.must && !r.off);
  const totalWeight = rules.reduce((sum, r) => sum + r.weight, 0);
  if (totalWeight <= 0) return { score: 0, breakdown: [] };
  let earned = 0;
  const breakdown = rules.map((r) => {
    const a_to_b = fieldFit(r, a, b);
    const b_to_a = fieldFit(r, b, a);
    const points = (r.weight * (a_to_b + b_to_a)) / 2;
    earned += points;
    return { field: r.field, weight: r.weight, a_to_b, b_to_a, points };
  });
  return { score: Math.round((1000 * earned) / totalWeight) / 10, breakdown };
}

export const meetsThreshold = (score: number, threshold: number) => score >= threshold;
