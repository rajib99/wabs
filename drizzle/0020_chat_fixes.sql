-- Voice messages are not understood, so this notice no longer suggests sending one. Only changed if the admin had not edited it.
UPDATE "settings" SET "value" = jsonb_set("value", '{unsupported_type}', to_jsonb('দুঃখিত, এই ধরনের ফাইল আমি বুঝতে পারি না। দয়া করে লিখে জানান।'::text))
  WHERE "key" = 'messages' AND "value"->>'unsupported_type' = 'দুঃখিত, এই ধরনের ফাইল আমি বুঝতে পারি না। লিখে বা ভয়েসে জানান।';
