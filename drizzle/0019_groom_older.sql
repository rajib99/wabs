-- The groom must be older than the bride, unless they said themselves that it need not be so.
-- The question is never asked (its condition needs its own answer); it holds what someone said on their own.
INSERT INTO "questions" ("key", "bengali_text", "field_type", "options", "order", "required", "active", "ask_condition")
  SELECT 'younger_groom_ok', 'পাত্রের বয়স পাত্রীর সমান বা কম হলেও কি চলবে?', 'select', '[{"value": "yes", "label": "হ্যাঁ, চলবে"}, {"value": "no", "label": "না, পাত্রের বয়স বেশি হতে হবে"}]'::jsonb, COALESCE(MAX("order"), 0) + 10, false, true, '{"field": "younger_groom_ok", "op": "exists"}'::jsonb FROM "questions"
ON CONFLICT ("key") DO NOTHING;
--> statement-breakpoint
UPDATE "settings" SET "value" = "value" || '[{"field": "age", "rule": "gap", "weight": 0, "must": true, "min": 1, "max": null, "unlessAgreed": true}]'::jsonb
  WHERE "key" = 'match_weights' AND NOT "value" @> '[{"field": "age", "rule": "gap"}]'::jsonb;
