-- Which marital status a partner may have. A hard matching filter, asked right after the preferred age.
-- Required for new profiles. People who already finished are asked the next time they greet BS with no proposal open.
INSERT INTO "questions" ("key", "bengali_text", "field_type", "options", "order", "required", "active")
  SELECT 'preferred_marital_status', 'বিয়ের জন্য কেমন পাত্র/পাত্রী বিবেচনা করবেন: শুধু বিবাহিত (আগে বিয়ে হয়েছিল, এখন তালাকপ্রাপ্ত বা বিধবা/বিপত্নীক), শুধু অবিবাহিত, নাকি দুটোই?', 'select', '[{"value": "previously_married", "label": "শুধু বিবাহিত"}, {"value": "never_married", "label": "শুধু অবিবাহিত"}, {"value": "both", "label": "দুটোই"}]'::jsonb, COALESCE((SELECT "order" FROM "questions" WHERE "key" = 'preferred_age_range'), MAX("order"), 0) + 5, true, true FROM "questions"
ON CONFLICT ("key") DO NOTHING;
