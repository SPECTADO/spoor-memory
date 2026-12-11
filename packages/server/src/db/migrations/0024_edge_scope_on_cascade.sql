-- Hand-written (data-model.md section 3): the edge scope guard of 0018 with one rule for deletes of many items.
-- The foreign-key actions of one DELETE run after all its rows are gone, in row order. When an edge's target
-- comes before its source, the target's ON DELETE SET NULL updates dst_id while the source is already missing:
-- the 0018 body found no source project and refused the whole delete with P0002 ('edge project must equal source
-- project'). Which comes first depends on the plan (an index on items.project_id changed it in 0023), and two
-- items that point at each other fail in either order. Now an UPDATE that keeps src_id and finds no source item
-- returns NEW unchecked: the src_id cascade of the same statement deletes the edge right after.
-- This cannot let an edge without a source in. src_id is NOT NULL with a foreign key to items that is not
-- deferrable (no constraint on edges is), so after every statement each edge's source exists. A missing source
-- is therefore seen only inside the delete that removes it, while its own cascade is still queued. An INSERT, or
-- an UPDATE that changes src_id, still runs every check (P0002 for a missing source, as before). Every other rule
-- is the 0018 body unchanged.
CREATE OR REPLACE FUNCTION spoor_edge_scope() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE src_p uuid; dst_p uuid; shared_p uuid; src_s text; dst_s text; src_h boolean; dst_h boolean;
BEGIN
  SELECT project_id, space INTO src_p, src_s FROM items WHERE id = NEW.src_id;
  IF NOT FOUND AND TG_OP = 'UPDATE' AND NEW.src_id = OLD.src_id THEN
    RETURN NEW; -- the source is being deleted in this statement and the edge goes with it (see above)
  END IF;
  SELECT id INTO shared_p FROM projects WHERE kind = 'shared';
  IF NEW.project_id IS DISTINCT FROM src_p THEN
    RAISE EXCEPTION 'edge project must equal source project' USING ERRCODE = 'P0002';
  END IF;
  IF NEW.dst_id IS NOT NULL THEN
    SELECT project_id, space INTO dst_p, dst_s FROM items WHERE id = NEW.dst_id;
    IF dst_p <> src_p THEN
      IF dst_p = shared_p AND src_p <> shared_p THEN
        NULL; -- a project item may point into `_shared`
      ELSIF src_p = shared_p THEN
        RAISE EXCEPTION 'edge crosses projects' USING ERRCODE = 'P0002';
      ELSIF NOT EXISTS (
        SELECT 1 FROM project_links
         WHERE consumer_id = src_p AND provider_id = dst_p AND status = 'active'
      ) THEN
        RAISE EXCEPTION 'edge crosses projects without an active link' USING ERRCODE = 'P0002';
      ELSIF NEW.kind NOT IN ('refines', 'supports', 'depends_on') THEN
        RAISE EXCEPTION 'only refines, supports and depends_on cross projects, not %', NEW.kind USING ERRCODE = 'SPL05';
      END IF;
    END IF;
    NEW.dst_project_id := dst_p;
    src_h := src_s IN ('library', 'skills');
    dst_h := dst_s IN ('library', 'skills');
    IF dst_h AND NOT src_h AND NEW.kind IN ('conflicts_with', 'supersedes', 'drafted_from') THEN
      RAISE EXCEPTION 'a library page or skill cannot be the target of %', NEW.kind USING ERRCODE = 'SPL01';
    END IF;
    IF src_h AND NOT dst_h AND NEW.kind = 'conflicts_with' THEN
      RAISE EXCEPTION 'a library page or skill cannot conflict with another item' USING ERRCODE = 'SPL01';
    END IF;
  ELSIF TG_OP = 'INSERT' THEN
    NEW.dst_project_id := NULL;
  END IF;
  RETURN NEW;
END $$;
