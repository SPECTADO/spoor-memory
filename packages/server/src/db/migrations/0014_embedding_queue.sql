-- The embedding queue (ADR-0075, docs/design/embedding-providers.md sections 3 and 5).
-- 1. Per-chunk embedding state. Constant defaults and no CHECK, so neither a table rewrite nor a scan of chunks.
ALTER TABLE "chunks" ADD COLUMN "embed_attempts" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "embed_next_at" timestamp with time zone DEFAULT '-infinity' NOT NULL;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "embed_error" text;--> statement-breakpoint
DROP INDEX "chunks_pending_idx";--> statement-breakpoint
CREATE INDEX "chunks_pending_idx" ON "chunks" USING btree ("model","embed_next_at","id") WHERE embedding IS NULL;--> statement-breakpoint
CREATE INDEX "chunks_pending_project_idx" ON "chunks" USING btree ("project_id","model") WHERE embedding IS NULL;--> statement-breakpoint
-- 2. Repair pending rows stored with the `dims = 1` fallback of prepareForTag (section 3.9): the tag's
-- `/<dims>` suffix is the truth. Only pending rows; an embedded row's dims is held by its vector's CHECK.
UPDATE "chunks" SET "dims" = substring("model" FROM '/(\d{1,4})$')::smallint
WHERE "embedding" IS NULL AND "model" ~ '/\d{1,4}$'
  AND "dims" <> substring("model" FROM '/(\d{1,4})$')::smallint
  AND substring("model" FROM '/(\d{1,4})$')::int BETWEEN 1 AND 2000;--> statement-breakpoint
-- 3. Health per model tag, written by embed-pending and by inline calls. Ephemeral: excluded from dumps.
CREATE TABLE "embedding_model_health" (
	"tag" text PRIMARY KEY NOT NULL,
	"last_ok_at" timestamp with time zone,
	"last_error_at" timestamp with time zone,
	"last_error_kind" text,
	"last_error_level" text,
	"last_error" text,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"backoff_until" timestamp with time zone,
	"batch_size" smallint,
	"last_latency_ms" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "embedding_model_health_last_error_level_check" CHECK (last_error_level IS NULL OR last_error_level IN ('provider','model','systemic','chunk')),
	CONSTRAINT "embedding_model_health_last_error_check" CHECK (last_error IS NULL OR length(last_error) <= 300)
);
