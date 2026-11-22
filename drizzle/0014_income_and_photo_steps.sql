-- 1. Unemployed means no income: the income question is skipped for them. Only where no condition was set by an admin.
UPDATE "questions" SET "ask_condition" = '{"field": "job_type", "op": "neq", "value": "unemployed"}'::jsonb WHERE "key" = 'income_range' AND "ask_condition" IS NULL;
--> statement-breakpoint
-- 2. The photo request no longer asks who may see the photo; that is asked after a photo arrives.
-- Messages and prompt change only where they still hold the default text, so admin edits are kept.
--> statement-breakpoint
UPDATE "settings" SET "value" = jsonb_set("value", '{photo_step_request}', to_jsonb('শেষ ধাপ: আপনার (বা যাঁর জন্য পাত্র/পাত্রী খুঁজছেন তাঁর) এক বা একাধিক ছবি এখানে পাঠান। এখন সম্ভব না হলে পরে পাঠালেও চলবে।'::text)) WHERE "key" = 'messages' AND "value" ->> 'photo_step_request' = 'শেষ ধাপ: আপনার (বা যাঁর জন্য পাত্র/পাত্রী খুঁজছেন তাঁর) এক বা একাধিক ছবি এখানে পাঠান।

কোনো উপযুক্ত প্রস্তাবের পক্ষ ছবি দেখতে চাইলে আমরা কি আপনার ছবি তাঁকে দেখাতে পারি? "হ্যাঁ" বা "না" লিখুন। "না" বললে প্রতিবার আপনার অনুমতি নিয়ে তবেই পাঠাব।';
--> statement-breakpoint
UPDATE "settings" SET "value" = jsonb_set("value", '{photo_step_retry}', to_jsonb('ছবিটি এখানে পাঠিয়ে দিন। এখন সম্ভব না হলে জানান, পরে পাঠালেও চলবে।'::text)) WHERE "key" = 'messages' AND "value" ->> 'photo_step_retry' = 'দয়া করে "হ্যাঁ" বা "না" লিখে জানান: কোনো উপযুক্ত প্রস্তাবের পক্ষ ছবি দেখতে চাইলে আপনার ছবি কি দেখাতে পারি?';
--> statement-breakpoint
UPDATE "settings" SET "value" = to_jsonb(replace("value" #>> '{}', 'If contact_step is "photo", answer what they said in short, then ask them to send one or more photos here and to reply "হ্যাঁ" or "না": may a suitable proposal see their photo when asked. You never record that answer; the system does.', 'If contact_step is "photo", answer what they said in short, then ask them to send one or more photos here (sending them later is fine too). Do not ask who may see the photo: the system asks that after a photo arrives.')) WHERE "key" = 'system_prompt' AND position('If contact_step is "photo", answer what they said in short, then ask them to send one or more photos here and to reply "হ্যাঁ" or "না": may a suitable proposal see their photo when asked. You never record that answer; the system does.' in "value" #>> '{}') > 0;
