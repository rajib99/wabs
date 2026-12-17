CREATE TABLE "question_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"phone" text NOT NULL,
	"question_key" text NOT NULL,
	"question_text" text NOT NULL,
	"asked_in" text[] DEFAULT '{}'::text[] NOT NULL,
	"replies" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"skipped_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "question_attempts" ADD CONSTRAINT "question_attempts_phone_users_phone_fk" FOREIGN KEY ("phone") REFERENCES "public"."users"("phone") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "question_attempts_phone_key_idx" ON "question_attempts" USING btree ("phone","question_key");--> statement-breakpoint
CREATE INDEX "question_attempts_status_idx" ON "question_attempts" USING btree ("status","skipped_at");