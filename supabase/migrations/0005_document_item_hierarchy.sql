-- =====================================================================
-- Steelman Billing — nested (parent/child) document line items
-- ---------------------------------------------------------------------
-- Adds an unlimited-depth hierarchy to public.document_items via a
-- self-referencing parent_item_id. The displayed numbering (1, 1.1,
-- 1.2.1 …) is NEVER stored — it is derived at render time from the
-- parent/child relationship plus sibling ordering (sr_order).
--
-- Safety / backward-compatibility guarantees:
--   * Existing rows keep parent_item_id = NULL  => they stay ROOT items.
--   * No existing data is destroyed or renumbered.
--   * The generated `total` column, RLS, and document-delete cascade all
--     remain exactly as before.
--   * Deleting a parent cascades to its descendants (ON DELETE CASCADE).
-- =====================================================================

-- 1) Self-referencing parent column (NULL = root item). ----------------
alter table public.document_items
  add column if not exists parent_item_id uuid
    references public.document_items (id) on delete cascade;

-- 2) Index for fetching / ordering siblings within a document. ---------
--    sr_order is reused as the document-wide pre-order sequence, so a
--    single (document_id, parent_item_id, sr_order) index covers both
--    "children of X in order" and stable sibling ordering.
create index if not exists idx_document_items_parent
  on public.document_items (document_id, parent_item_id, sr_order);

-- 3) Integrity: a row can never be its own parent (cheap CHECK). --------
do $$ begin
  alter table public.document_items
    add constraint document_items_no_self_parent
    check (parent_item_id is null or parent_item_id <> id);
exception when duplicate_object then null; end $$;

-- 4) Integrity: parent must live in the SAME document and the hierarchy
--    must stay acyclic. Enforced server-side (defense in depth on top of
--    the application layer + RLS) so a crafted request can never build an
--    invalid or cross-document tree.
create or replace function public.trg_document_items_validate_parent()
returns trigger
language plpgsql
as $$
declare
  v_parent_doc uuid;
  v_ancestor   uuid;
  v_guard      int := 0;
begin
  if new.parent_item_id is null then
    return new;
  end if;

  if new.parent_item_id = new.id then
    raise exception 'A document item cannot be its own parent';
  end if;

  -- Parent must exist and belong to the same document.
  select document_id into v_parent_doc
    from public.document_items
   where id = new.parent_item_id;

  if v_parent_doc is null then
    raise exception 'Parent item % does not exist', new.parent_item_id;
  end if;

  if v_parent_doc <> new.document_id then
    raise exception 'Parent item must belong to the same document';
  end if;

  -- Walk the ancestor chain; reaching this row again means a cycle.
  v_ancestor := new.parent_item_id;
  while v_ancestor is not null loop
    if v_ancestor = new.id then
      raise exception 'Circular document item hierarchy detected';
    end if;
    v_guard := v_guard + 1;
    if v_guard > 10000 then
      raise exception 'Document item hierarchy too deep or cyclic';
    end if;
    select parent_item_id into v_ancestor
      from public.document_items
     where id = v_ancestor;
  end loop;

  return new;
end;
$$;

drop trigger if exists document_items_validate_parent on public.document_items;
create trigger document_items_validate_parent
  before insert or update on public.document_items
  for each row execute function public.trg_document_items_validate_parent();

-- Refresh PostgREST's schema cache so the new column is usable immediately.
notify pgrst, 'reload schema';
