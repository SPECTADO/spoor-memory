CREATE TABLE "live_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "live_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"session_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"agent_id" text,
	"parent_agent_id" text,
	"tool_use_id" text,
	"prompt_id" text,
	"name" text,
	"target" text,
	"model" text,
	"model_source" text,
	"duration_ms" integer,
	"outcome" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"matched_request_id" bigint,
	CONSTRAINT "live_events_kind_check" CHECK (kind IN ('session_start','prompt','tool','tool_end','agent_start','agent_stop','waiting','turn_end','spoor','inject','session_end')),
	CONSTRAINT "live_events_model_source_check" CHECK (model_source IN ('requested','resolved','transcript','inherited','meta')),
	CONSTRAINT "live_events_outcome_check" CHECK (outcome IN ('ok','error','interrupted'))
);
--> statement-breakpoint
ALTER TABLE "live_sessions" ADD COLUMN "stats" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "live_sessions" ADD COLUMN "events_n" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "live_events" ADD CONSTRAINT "live_events_session_id_live_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."live_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "live_events_session_idx" ON "live_events" USING btree ("session_id","id");--> statement-breakpoint
CREATE INDEX "live_events_project_idx" ON "live_events" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "live_events_matched_idx" ON "live_events" USING btree ("matched_request_id") WHERE matched_request_id IS NOT NULL;
--> statement-breakpoint
-- Project request statistics (api.md 10.3, `GET /projects/:slug/requests/stats`) filter one project over 14 days; `request_log_project_idx` is ordered by id, so without this index the query reads every row of the project.
CREATE INDEX "request_log_project_at_idx" ON "request_log" USING btree ("project_id","at");
