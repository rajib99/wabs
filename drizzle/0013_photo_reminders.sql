ALTER TABLE "users" ADD COLUMN "photo_declined" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "photo_reminded_at" timestamp with time zone;