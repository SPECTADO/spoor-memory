CREATE TABLE "live_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"owner" text NOT NULL,
	"session_key" text NOT NULL,
	"user_id" uuid,
	"token_id" uuid,
	"token_name" text,
	"client" text,
	"model" text,
	"effort" text,
	"title" text,
	"prompt" text,
	"state" text DEFAULT 'idle' NOT NULL,
	"state_ts" bigint DEFAULT 0 NOT NULL,
	"detail" boolean DEFAULT false NOT NULL,
	"tool_name" text,
	"tool_target" text,
	"agents" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"turns" integer DEFAULT 0 NOT NULL,
	"spoor_calls" integer DEFAULT 0 NOT NULL,
	"skills_spoor" integer DEFAULT 0 NOT NULL,
	"skills_other" integer DEFAULT 0 NOT NULL,
	"skill_names" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_skill" text,
	"last_skill_ts" bigint,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"ended_ts" bigint,
	CONSTRAINT "live_sessions_owner_key" UNIQUE("project_id","owner","session_key"),
	CONSTRAINT "live_sessions_state_check" CHECK (state IN ('working','idle'))
);
--> statement-breakpoint
ALTER TABLE "live_sessions" ADD CONSTRAINT "live_sessions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_sessions" ADD CONSTRAINT "live_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "live_sessions_project_idx" ON "live_sessions" USING btree ("project_id","last_seen_at" DESC NULLS LAST);