-- Hand-written (ADR-0044, data-model.md sections 3 and 6): the library guards of 0004 extended to skills, and
-- the reserved k<n> slug backfill.

-- Edge scope guard: the 0004 body with "library" widened to the human-only spaces (library, skills). Refused
-- with SQLSTATE SPL01:
--   (a) conflicts_with, supersedes or drafted_from from an agent-writable item to a library page or skill;
--   (b) conflicts_with from a library page or skill to an agent-writable item (stored once, read both ways).
-- Edges inside the human-only spaces and their other outgoing links are a human choice at save time.
CREATE OR REPLACE FUNCTION spoor_edge_scope() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE src_p uuid; dst_p uuid; shared_p uuid; src_s text; dst_s text; src_h boolean; dst_h boolean;
BEGIN
  SELECT project_id, space INTO src_p, src_s FROM items WHERE id = NEW.src_id;
  SELECT id INTO shared_p FROM projects WHERE kind = 'shared';
  IF NEW.project_id IS DISTINCT FROM src_p THEN
    RAISE EXCEPTION 'edge project must equal source project' USING ERRCODE = 'P0002';
  END IF;
  IF NEW.dst_id IS NOT NULL THEN
    SELECT project_id, space INTO dst_p, dst_s FROM items WHERE id = NEW.dst_id;
    IF dst_p <> src_p AND (dst_p <> shared_p OR src_p = shared_p) THEN
      RAISE EXCEPTION 'edge crosses projects' USING ERRCODE = 'P0002';
    END IF;
    src_h := src_s IN ('library', 'skills');
    dst_h := dst_s IN ('library', 'skills');
    IF dst_h AND NOT src_h AND NEW.kind IN ('conflicts_with', 'supersedes', 'drafted_from') THEN
      RAISE EXCEPTION 'a library page or skill cannot be the target of %', NEW.kind USING ERRCODE = 'SPL01';
    END IF;
    IF src_h AND NOT dst_h AND NEW.kind = 'conflicts_with' THEN
      RAISE EXCEPTION 'a library page or skill cannot conflict with another item' USING ERRCODE = 'SPL01';
    END IF;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint

-- Library pages and skills are written by humans in the web UI: a revision of one made through MCP or the CLI
-- is refused (SPL02). The trigger of 0004 keeps its name; only the function body changes.
CREATE OR REPLACE FUNCTION spoor_library_revision_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.via IN ('mcp', 'cli')
     AND EXISTS (SELECT 1 FROM items WHERE id = NEW.item_id AND space IN ('library', 'skills')) THEN
    RAISE EXCEPTION 'library pages and skills are edited by humans in the web UI' USING ERRCODE = 'SPL02';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint

-- `k<n>` is now a handle shape (K5): rename such slugs to `x-k<n>`, as itemSlug does for new items, and the
-- refs of the edges that point at a renamed item. Bodies are not rewritten (revisions are append-only); a
-- body that links [[k<n>]] reads it as a skill handle on its next save and must be re-saved as [[x-k<n>]].
DO $$
DECLARE renamed int; kept int; bodies int;
BEGIN
  CREATE TEMP TABLE spoor_k_slug_renamed ON COMMIT DROP AS
    SELECT i.id FROM items i
    WHERE i.slug ~ '^k[0-9]+$' AND length(i.slug) <= 78
      AND NOT EXISTS (
        SELECT 1 FROM items o WHERE o.project_id = i.project_id AND o.space = i.space AND o.slug = 'x-' || i.slug
      );
  UPDATE items SET slug = 'x-' || slug WHERE id IN (SELECT id FROM spoor_k_slug_renamed);
  GET DIAGNOSTICS renamed = ROW_COUNT;
  -- wikilinks store `k7` or `shared:k7`; typed edges into `_shared` store `shared:<space>/k7`
  UPDATE edges e SET dst_ref = regexp_replace(e.dst_ref, '^(shared:(?:[a-z]+/)?)?', '\1x-')
  WHERE e.dst_id IN (SELECT id FROM spoor_k_slug_renamed)
    AND e.dst_ref ~ '^(shared:([a-z]+/)?)?k[0-9]+$'
    AND (e.kind = 'wikilink' OR e.dst_ref LIKE 'shared:%/%')
    AND NOT EXISTS (
      SELECT 1 FROM edges o
      WHERE o.src_id = e.src_id AND o.kind = e.kind
        AND o.dst_ref = regexp_replace(e.dst_ref, '^(shared:(?:[a-z]+/)?)?', '\1x-')
    );
  SELECT count(*) INTO kept FROM items WHERE slug ~ '^k[0-9]+$';
  SELECT count(*) INTO bodies FROM items WHERE body ~* '\[\[(shared:)?\s*k[0-9]+\s*[]#|]';
  RAISE NOTICE 'skills_guards: % item slug(s) k<n> renamed to x-k<n>; % not renamed (x- slug taken or too long, still reachable by handle or uuid); % item body(ies) link [[k<n>]] and must be re-saved as [[x-k<n>]]',
    renamed, kept, bodies;
  DROP TABLE spoor_k_slug_renamed;
END $$;
