-- Baseline schema of LeadFair: every table, function, policy, grant and the sync projection in one file.
-- It replaces the earlier migration chain (squashed before the first public release; the schema is the same,
-- except that the default job namespace was renamed from lc to lf before release).
-- Generated with pg_dump --schema-only --no-owner from a database migrated with that chain. Migrations run as
-- the owner role, so every object here is owned by leadfair_owner. New changes go into new files (0002_...).
-- Function bodies are checked when they first run, not here: they may name tables created further down.
set local check_function_bodies = false;

-- *not* creating schema, since initdb creates it

CREATE SCHEMA sync;

CREATE FUNCTION public._lc_audit_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  raise exception 'audit_log is append-only (% blocked)', tg_op using errcode = 'insufficient_privilege';
end $$;

CREATE FUNCTION public._lc_backfill_0700() RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $$
declare
  t uuid;
  r record;
  n integer := 0;
begin
  lock table person, person_key, person_key_block, person_merge in share row exclusive mode;
  perform set_config('lc.person_origin', 'backfill_0700', true);
  perform set_config('lc.person_bulk', 'on', true);
  -- FORCE RLS binds the owner: the tenant list comes from `tenant` (auth_definer policy), rows per tenant
  for t in select id from tenant order by id loop
    perform set_config('app.tenant_id', t::text, true);
    for r in select l.id from lead l where l.tenant_id = t and l.person_id is null and l.deleted_at is null and l.erased_at is null order by l.captured_at, l.id loop
      update lead l set person_id = _lc_person_resolve(l.tenant_id, l.id, l.event_id, l.source, l.contact, l.raw_qr, null)
        where l.tenant_id = t and l.id = r.id and l.person_id is null;
      n := n + 1;
    end loop;
  end loop;
  perform set_config('lc.person_bulk', '', true);
  perform set_config('lc.person_origin', '', true);
  perform set_config('app.tenant_id', '', true);
  return n;
end $$;

CREATE FUNCTION public._lc_backfill_0700_owner() RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $_$
declare t uuid;
begin
  for t in select id from tenant order by id loop
    perform set_config('app.tenant_id', t::text, true);
    update lead set owner_user_id = case when captured_by_principal ~ '^user:[0-9a-f-]{36}$' then substr(captured_by_principal, 6)::uuid end,
                    owner_label = left(captured_by, 200)
      where tenant_id = t and owner_label is null;
  end loop;
  perform set_config('app.tenant_id', '', true);
end $_$;

CREATE FUNCTION public._lc_backfill_0700_revert() RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  t uuid;
  n integer := 0;
  c integer;
begin
  for t in select id from tenant order by id loop
    perform set_config('app.tenant_id', t::text, true);
    update lead set person_id = null where tenant_id = t and person_id in (select id from person where tenant_id = t and origin = 'backfill_0700');
    get diagnostics c = row_count;
    n := n + c;
  end loop;
  perform set_config('app.tenant_id', '', true);
  return n;
end $$;

CREATE FUNCTION public._lc_backfill_0701() RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $_$
declare
  t uuid;
  n integer := 0;
  c integer;
begin
  for t in select id from tenant order by id loop
    perform set_config('app.tenant_id', t::text, true);
    insert into note_entry (tenant_id, id, lead_id, author_principal, author_user_id, author_label, body, created_at, hlc, origin, visibility)
    select l.tenant_id, _lc_legacy_note_id(l.tenant_id, l.id), l.id, l.captured_by_principal,
           case when l.captured_by_principal ~ '^user:[0-9a-f-]{36}$' then substr(l.captured_by_principal, 6)::uuid end,
           left(l.captured_by, 200), left(btrim(l.notes), 5000), l.captured_at,
           coalesce(l.field_hlc ->> 'notes', lpad(floor(extract(epoch from l.captured_at) * 1000)::bigint::text, 15, '0') || '.000000.server'),
           'legacy', 'owner'
    from lead l where l.tenant_id = t and l.erased_at is null and btrim(coalesce(l.notes, '')) <> ''
    on conflict (tenant_id, id) do nothing;
    get diagnostics c = row_count;
    n := n + c;
  end loop;
  perform set_config('app.tenant_id', '', true);
  return n;
end $_$;

CREATE FUNCTION public._lc_backfill_0701_revert() RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  t uuid;
  n integer := 0;
  c integer;
begin
  for t in select id from tenant order by id loop
    perform set_config('app.tenant_id', t::text, true);
    delete from note_entry where tenant_id = t and origin = 'legacy';
    get diagnostics c = row_count;
    n := n + c;
  end loop;
  perform set_config('app.tenant_id', '', true);
  return n;
end $$;

CREATE FUNCTION public._lc_capturer_owner(p_tenant uuid, p_event uuid, p_principal text) RETURNS uuid
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $_$
  select m.user_id from event e
    join membership m on m.tenant_id = e.tenant_id and p_principal ~ '^user:[0-9a-f-]{36}$' and m.user_id::text = substr(p_principal, 6)
   where e.tenant_id = p_tenant and e.id = p_event and e.capturer_owns_unmatched
     and m.role in ('owner', 'admin', 'event_manager', 'booth_staff', 'expert')
     and (m.role in ('owner', 'admin') or m.event_scopes is null or p_event = any(m.event_scopes))
$_$;

CREATE FUNCTION public._lc_conflict_log_erase() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  delete from conflict_log where tenant_id = old.tenant_id and entity = 'lead' and entity_id = old.id;
  return old;
end $$;

CREATE FUNCTION public._lc_consent_records() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
declare
  c jsonb := new.consent;
  given timestamptz := _lc_ts(new.consent ->> 'capturedAt', now());
  capturing boolean := tg_op = 'INSERT' or old.completed_at is null;
  per_purpose boolean := jsonb_typeof(new.consent -> 'purposes') = 'object';
  p text;
  e jsonb;
  oe jsonb;
  st text;          -- 'yes' | 'no' | 'none' (shown, no answer)
  on_ boolean;
  was_on boolean;
  meth text;
  pmeth text;
  sig boolean := coalesce(c ->> 'signature', '') <> '';
  lang text;
  plang text;
  pver text;
  pgiven timestamptz;
  tv uuid;
  ptv uuid;
  qver text;
  qid uuid;
  qbuiltin boolean;
  nid uuid;
  nver text;
  nlang text;
  email text := nullif(trim(coalesce(new.contact ->> 'email', '')), '');
  rec_id uuid;
  at_cap boolean;
  recorder text := left(new.captured_by_principal, 200);
begin
  if new.erased_at is not null then return null; end if;
  if tg_op = 'INSERT' then
    insert into consent_record (tenant_id, lead_id, purpose, legal_basis, method, given_at, at_capture)
      values (new.tenant_id, new.id, 'lead_capture', 'legitimate_interest', 'notice', coalesce(new.captured_at, now()), true)
      on conflict (tenant_id, lead_id, purpose) do nothing;
  elsif old.consent is not distinct from new.consent then
    return null;
  end if;
  lang := lower(left(coalesce(c ->> 'language', to_jsonb(new) ->> 'visitor_language', ''), 2));
  if lang not in ('de', 'en') then lang := null; end if;
  meth := case when c ->> 'method' in ('spoken', 'visitor_screen') then c ->> 'method' when sig then 'signature' else 'checkbox' end;
  begin
    tv := (c ->> 'textVersionId')::uuid;
  exception when others then tv := null;
  end;
  foreach p in array array['marketing_email', 'partner_sharing'] loop
    qver := null; qid := null; qbuiltin := null;
    if per_purpose then
      -- 1.2: only the purpose's own entry counts; a purpose without an entry is left as it is
      e := c -> 'purposes' -> p;
      if e is null or jsonb_typeof(e) <> 'object' then continue; end if;
      if tg_op = 'UPDATE' and jsonb_typeof(old.consent -> 'purposes') = 'object' then
        oe := old.consent -> 'purposes' -> p;
        -- unchanged entry (same answer, same time) = nothing to record for this purpose
        if oe is not null and (oe -> 'given') is not distinct from (e -> 'given') and (oe ->> 'at') is not distinct from (e ->> 'at') then
          -- the answer stands as recorded; only the visitor's signature may have been added (or reset) since
          update consent_record set has_signature = sig, updated_at = now()
            where tenant_id = new.tenant_id and lead_id = new.id and purpose = p and withdrawn_at is null and has_signature is distinct from sig;
          continue;
        end if;
      end if;
      st := case jsonb_typeof(e -> 'given') when 'boolean' then case when (e ->> 'given')::boolean then 'yes' else 'no' end else 'none' end;
      pmeth := case when e ->> 'method' in ('spoken', 'visitor_screen') then e ->> 'method' else meth end;
      pver := left(e ->> 'version', 64);
      plang := lower(left(coalesce(e ->> 'language', ''), 2));
      if plang not in ('de', 'en') then plang := lang; end if;
      pgiven := _lc_ts(e ->> 'at', given);
      begin
        ptv := (e ->> 'textVersionId')::uuid;
      exception when others then ptv := null;
      end;
      if jsonb_typeof(e -> 'question') = 'object' then
        qver := left(e -> 'question' ->> 'version', 64);
        begin
          qid := (e -> 'question' ->> 'textVersionId')::uuid;
        exception when others then qid := null;
        end;
        qbuiltin := coalesce((e -> 'question' ->> 'builtin')::boolean, qid is null);
      end if;
    else
      -- 1.1 payload (older apps): the top-level fields, as before
      st := case when coalesce((c ->> (case p when 'marketing_email' then 'marketingEmail' else 'partnerShare' end))::boolean, false) then 'yes' else 'no' end;
      pmeth := meth;
      pver := left(c ->> 'noticeVersion', 64);
      plang := lang;
      pgiven := given;
      ptv := case when p = 'marketing_email' then tv end;
    end if;
    on_ := st = 'yes';
    select withdrawn_at is null into was_on from consent_record where tenant_id = new.tenant_id and lead_id = new.id and purpose = p;
    if on_ then
      nid := null; nver := pver; nlang := plang;
      if ptv is not null then
        select n.id, n.version, n.language into nid, nver, nlang from consent_notice n where n.tenant_id = new.tenant_id and n.id = ptv and n.purpose = p;
        if nid is null then nver := pver; nlang := plang; end if;
      end if;
      if nid is null then
        select n.id into nid from consent_notice n where n.tenant_id = new.tenant_id and n.purpose = p and n.version = pver and n.language = nlang limit 1;
      end if;
      -- a fresh record (new lead) gets its first DOI cycle in the same insert (bulk writes stay cheap);
      -- an existing one is reset below
      insert into consent_record (tenant_id, lead_id, purpose, legal_basis, notice_version, notice_id, language, method, given_at, at_capture, recorded_by, has_signature,
                                  doi_status, doi_block, doi_language, doi_cycle, question_version, question_id, question_builtin)
        values (new.tenant_id, new.id, p, 'consent', nver, nid, nlang, pmeth, pgiven, capturing,
                recorder, sig,
                case when p <> 'marketing_email' or not capturing then 'not_required' when email is null then 'held' else 'pending' end,
                case when p = 'marketing_email' and capturing and email is null then 'waiting_for_address' else null end,
                nlang, case when p = 'marketing_email' then 1 else 0 end, qver, qid, qbuiltin)
        on conflict (tenant_id, lead_id, purpose) do update set notice_version = excluded.notice_version, notice_id = excluded.notice_id,
          language = excluded.language, method = excluded.method, given_at = excluded.given_at, withdrawn_at = null,
          recorded_by = excluded.recorded_by, has_signature = excluded.has_signature,
          question_version = excluded.question_version, question_id = excluded.question_id, question_builtin = excluded.question_builtin,
          -- a re-consent after a withdrawal, or a consent added after completion, is not booth consent
          at_capture = case when consent_record.withdrawn_at is null then consent_record.at_capture else excluded.at_capture end,
          recorded_at = now(), updated_at = now()
        returning id, at_capture into rec_id, at_cap;
      if was_on is not true then
        insert into consent_history (tenant_id, lead_id, purpose, change, method, notice_version, device_time, language, recorded_by)
          values (new.tenant_id, new.id, p, 'given', pmeth, nver, pgiven, nlang, recorder);
        -- a booth consent for marketing e-mail starts the double opt-in (held until an address is known)
        if p = 'marketing_email' and tg_op <> 'INSERT' then
          update consent_record set
            doi_status = case when not at_cap then 'not_required' when email is null then 'held' else 'pending' end,
            doi_block = case when at_cap and email is null then 'waiting_for_address' else null end,
            doi_due_at = null, doi_sent_at = null, doi_reminded_at = null, doi_expires_at = null, doi_confirmed_at = null,
            doi_ip = null, doi_declined_at = null, doi_language = nlang, doi_cycle = doi_cycle + 1,
            doi_recipient_hash = null, doi_message_id = null, doi_version = null, doi_mail_language = null, doi_retry_at = null
          where tenant_id = new.tenant_id and id = rec_id;
          if at_cap and email is not null then perform _lc_doi_schedule(new.tenant_id, rec_id, new.event_id); end if;
        elsif p = 'marketing_email' and at_cap and email is not null then
          perform _lc_doi_schedule(new.tenant_id, rec_id, new.event_id);
        end if;
      end if;
    elsif st = 'no' then
      update consent_record set withdrawn_at = now(), updated_at = now()
        where tenant_id = new.tenant_id and lead_id = new.id and purpose = p and withdrawn_at is null;
      if was_on then
        insert into consent_history (tenant_id, lead_id, purpose, change, method, notice_version, device_time, language, recorded_by)
          values (new.tenant_id, new.id, p, 'withdrawn', case when per_purpose then pmeth end, case when per_purpose then pver end,
                  case when per_purpose then pgiven end, case when per_purpose then plang end, recorder);
      elsif per_purpose then
        -- "asked, refused" is evidence, distinct from "not asked"
        insert into consent_history (tenant_id, lead_id, purpose, change, method, notice_version, device_time, language, recorded_by)
          values (new.tenant_id, new.id, p, 'refused', pmeth, pver, pgiven, plang, recorder);
      end if;
    else
      -- given: null (visitor screen shown, given back without an answer): history only, a standing answer stays
      insert into consent_history (tenant_id, lead_id, purpose, change, method, notice_version, device_time, language, recorded_by)
        values (new.tenant_id, new.id, p, 'shown_no_answer', pmeth, pver, pgiven, plang, recorder);
    end if;
  end loop;
  return null;
end $$;

CREATE FUNCTION public._lc_country_code(p text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $_$
  select case
    when p is null or btrim(p) = '' then null
    when upper(btrim(p)) ~ '^[A-Z]{2}$' then case upper(btrim(p)) when 'UK' then 'GB' else upper(btrim(p)) end
    else (select c from (values
      ('DE', 'germany'), ('DE', 'deutschland'), ('AT', 'austria'), ('AT', 'österreich'), ('AT', 'oesterreich'),
      ('CH', 'switzerland'), ('CH', 'schweiz'), ('CH', 'suisse'), ('NL', 'netherlands'), ('NL', 'niederlande'),
      ('BE', 'belgium'), ('BE', 'belgien'), ('LU', 'luxembourg'), ('LU', 'luxemburg'), ('FR', 'france'), ('FR', 'frankreich'),
      ('IT', 'italy'), ('IT', 'italien'), ('ES', 'spain'), ('ES', 'spanien'), ('PL', 'poland'), ('PL', 'polen'),
      ('CZ', 'czech republic'), ('CZ', 'czechia'), ('CZ', 'tschechien'), ('DK', 'denmark'), ('DK', 'dänemark'),
      ('SE', 'sweden'), ('SE', 'schweden'), ('GB', 'united kingdom'), ('GB', 'great britain'), ('GB', 'england'),
      ('US', 'united states'), ('US', 'usa'), ('US', 'vereinigte staaten')) t(c, n) where n = lower(btrim(p)) limit 1)
  end
$_$;

CREATE FUNCTION public._lc_crm_written_erase() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  delete from crm_written where tenant_id = old.tenant_id and lead_id = old.id;
  return null;
end $$;

CREATE FUNCTION public._lc_device_activity() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
declare
  dev text := nullif(current_setting('lc.device_id', true), '');
begin
  insert into device_activity (tenant_id, event_id, day, device_id)
    select new.tenant_id, new.event_id, (new.captured_at at time zone e.time_zone)::date, left(coalesce(dev, new.captured_by_principal), 200)
    from event e where e.tenant_id = new.tenant_id and e.id = new.event_id
    on conflict do nothing;
  return null;
end $$;

CREATE FUNCTION public._lc_device_wipe_sessions() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if new.wipe_requested_at is not null and old.wipe_requested_at is null then
    update auth_session set revoked_at = coalesce(revoked_at, now()), revoke_reason = coalesce(revoke_reason, 'wiped')
      where bound_tenant = new.tenant_id and device_id = new.id and revoked_at is null;
  end if;
  return new;
end $$;

CREATE FUNCTION public._lc_doi_release() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  r record;
  e_new text := nullif(lower(trim(coalesce(new.contact ->> 'email', ''))), '');
  e_old text := nullif(lower(trim(coalesce(old.contact ->> 'email', ''))), '');
begin
  if new.erased_at is not null then return null; end if;
  if e_new is not distinct from e_old then return null; end if;
  for r in select id, doi_status from consent_record where tenant_id = new.tenant_id and lead_id = new.id and purpose = 'marketing_email'
             and doi_status in ('held', 'pending', 'confirmed', 'expired') and withdrawn_at is null and at_capture loop
    update consent_record set
      doi_status = case when e_new is null then 'held' else 'pending' end,
      doi_block = case when e_new is null then 'waiting_for_address' else null end,
      doi_cycle = doi_cycle + 1, doi_due_at = null, doi_sent_at = null, doi_reminded_at = null, doi_expires_at = null,
      doi_confirmed_at = null, doi_ip = null, doi_recipient_hash = null, doi_message_id = null, doi_version = null,
      doi_mail_language = null, doi_retry_at = null, updated_at = now()
    where tenant_id = new.tenant_id and id = r.id;
    if r.doi_status = 'confirmed' then
      insert into consent_history (tenant_id, lead_id, purpose, change, method) values (new.tenant_id, new.id, 'marketing_email', 'withdrawn', 'address_changed');
    end if;
    if e_new is not null then perform _lc_doi_schedule(new.tenant_id, r.id, new.event_id); end if;
  end loop;
  return null;
end $$;

CREATE FUNCTION public._lc_doi_schedule(p_tenant uuid, p_record uuid, p_event uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $_$
declare
  v_ns     text := coalesce(nullif(current_setting('app.job_ns', true), ''), 'lf');
  v_timing text;
  v_tz     text;
  v_due    timestamptz := now();
begin
  if v_ns !~ '^[a-z0-9]{1,32}$' then v_ns := 'lf'; end if;
  -- no verified sending domain: nothing can go out; the periodic sweep sends once the domain is active
  -- (keeps bulk imports of a tenant without a domain cheap)
  if not exists (select 1 from sending_domain d where d.tenant_id = p_tenant and d.deleted_at is null and d.status = 'active') then return; end if;
  select doi_timing into v_timing from mail_policy where tenant_id = p_tenant;
  if coalesce(v_timing, 'on_sync') = 'day_end' then
    select coalesce(e.time_zone, 'Europe/Berlin') into v_tz from event e where e.tenant_id = p_tenant and e.id = p_event;
    v_due := greatest(now(), ((now() at time zone v_tz)::date + time '18:00') at time zone v_tz);
  end if;
  -- on_sync: due now (doi_due_at stays null = due); only day_end stores a time (bulk writes stay cheap)
  if v_due > now() then update consent_record set doi_due_at = v_due where tenant_id = p_tenant and id = p_record; end if;
  perform graphile_worker.lc_add_job(v_ns || '.doi.send', json_build_object('tenantId', p_tenant, 'consentId', p_record),
    null, v_due, 8, v_ns || '.doi.' || p_record);
end $_$;

CREATE FUNCTION public._lc_draft_erase() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  delete from followup_draft where tenant_id = new.tenant_id and lead_id = new.id;
  delete from followup_draft_quota where tenant_id = new.tenant_id and lead_id = new.id;
  return null;
end $$;

CREATE FUNCTION public._lc_event_questionnaire_def() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  new.questionnaire_def := (select def from questionnaire_version
                            where tenant_id = new.tenant_id and id = new.questionnaire_version_id);
  return new;
end $$;

CREATE FUNCTION public._lc_help_unlink() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  update help_request set lead_id = null where tenant_id = new.tenant_id and lead_id = new.id;
  delete from lead_task where tenant_id = new.tenant_id and lead_id = new.id;
  return null;
end $$;

CREATE FUNCTION public._lc_import_row_erase() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  e text := lower(nullif(btrim(old.contact ->> 'email'), ''));
  f text := lower(nullif(btrim(old.contact ->> 'firstName'), ''));
  l text := lower(nullif(btrim(old.contact ->> 'lastName'), ''));
  b text := case when old.source = 'badge' then lower(nullif(regexp_replace(coalesce(old.raw_qr, ''), '\s', '', 'g'), '')) end;
begin
  delete from import_row r where r.tenant_id = new.tenant_id and (r.lead_id = new.id or (r.job_id in (select j.id from import_job j where j.tenant_id = new.tenant_id and j.event_id = new.event_id)
    and exists (select 1 from unnest(r.cells) c0, lateral (select lower(btrim(c0)) as c) x where
      (e is not null and x.c = e)
      or (b is not null and regexp_replace(x.c, '\s', '', 'g') = b)
      or (f is not null and l is not null and (x.c = f || ' ' || l or x.c = l || ', ' || f or x.c = l || ' ' || f or x.c like '% ' || f || ' ' || l)))
    or (f is not null and l is not null and r.job_id in (select j.id from import_job j where j.tenant_id = new.tenant_id and j.event_id = new.event_id)
      and exists (select 1 from unnest(r.cells) c where lower(btrim(c)) = f) and exists (select 1 from unnest(r.cells) c where lower(btrim(c)) = l))));
  delete from import_part p where p.tenant_id = new.tenant_id and p.job_id in (select j.id from import_job j where j.tenant_id = new.tenant_id and j.event_id = new.event_id and j.status = 'uploading');
  return null;
end $$;

CREATE FUNCTION public._lc_intention_of(p_tenant uuid, p_event uuid, p_answers jsonb) RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
  select left(p_answers ->> (q ->> 'id'), 500)
  from event e, jsonb_array_elements(case when jsonb_typeof(e.questionnaire_def -> 'questions') = 'array' then e.questionnaire_def -> 'questions' else '[]' end) q
  where e.tenant_id = p_tenant and e.id = p_event and q ->> 'intention' = 'true' and jsonb_typeof(p_answers -> (q ->> 'id')) = 'string'
  limit 1
$$;

CREATE FUNCTION public._lc_is_role_address(p_tenant uuid, e text) RETURNS boolean
    LANGUAGE plpgsql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  local text := split_part(e, '@', 1);
  cached text := current_setting('lc.role_parts', true);
  extra text[];
begin
  if local = any(_lc_role_local_parts()) then return true; end if;
  -- the workspace's own list, read once per transaction (hot path: every conversation write)
  if cached is null or cached = '' or split_part(cached, '|', 1) <> p_tenant::text then
    select coalesce(array(select lower(jsonb_array_elements_text(t.settings -> 'personKeyRoleLocalParts'))), '{}') into extra
      from tenant t where t.id = p_tenant and jsonb_typeof(t.settings -> 'personKeyRoleLocalParts') = 'array';
    cached := p_tenant::text || '|' || array_to_string(coalesce(extra, '{}'), '|');
    perform set_config('lc.role_parts', cached, true);
  end if;
  return local = any((string_to_array(cached, '|'))[2:]);
end $$;

CREATE FUNCTION public._lc_lead_account_gone() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if (new.erased_at is not null and old.erased_at is null) or (new.deleted_at is not null and old.deleted_at is null) then
    delete from lead_account where tenant_id = new.tenant_id and lead_id = new.id;
  end if;
  return new;
end $$;

CREATE FUNCTION public._lc_lead_crm_status() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  if new.target = 'crm' then
    update lead set crm_status = new.status, crm_reason = new.reason
    where tenant_id = new.tenant_id and id = new.lead_id
      and (crm_status is distinct from new.status or crm_reason is distinct from new.reason);
  end if;
  return null;
end $$;

CREATE FUNCTION public._lc_lead_erased_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  if old.erased_at is not null then return null; end if;
  return new;
end $$;

CREATE FUNCTION public._lc_lead_event_data(p_tenant uuid, p_lead uuid) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
  select jsonb_build_object('leadId', l.id, 'eventId', l.event_id, 'source', l.source, 'status', l.status,
           'crmStatus', s.status, 'version', greatest(l.rev, coalesce(s.rev, 0)), 'url', '/v1/leads/' || l.id)
  from lead l left join lead_sync s on s.tenant_id = l.tenant_id and s.lead_id = l.id and s.target = 'crm'
  where l.tenant_id = p_tenant and l.id = p_lead and l.deleted_at is null
$$;

CREATE FUNCTION public._lc_lead_intention() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  new.intention := _lc_intention_of(new.tenant_id, new.event_id, new.answers);
  return new;
end $$;

CREATE FUNCTION public._lc_lead_legacy_note() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $_$
declare
  nid uuid := _lc_legacy_note_id(new.tenant_id, new.id);
  body text := btrim(coalesce(new.notes, ''));
begin
  if new.erased_at is not null then
    -- erasure (SPEC-24): every entry of the conversation goes, in this transaction
    delete from note_entry where tenant_id = new.tenant_id and lead_id = new.id;
    return null;
  end if;
  if body = '' then
    -- cleared through the legacy field; a tombstone (deleted through the log) stays
    delete from note_entry where tenant_id = new.tenant_id and id = nid and deleted_at is null;
    return null;
  end if;
  insert into note_entry (tenant_id, id, lead_id, author_principal, author_user_id, author_label, body, created_at, hlc, origin, visibility)
  values (new.tenant_id, nid, new.id, new.captured_by_principal,
          case when new.captured_by_principal ~ '^user:[0-9a-f-]{36}$' then substr(new.captured_by_principal, 6)::uuid end,
          left(new.captured_by, 200), left(body, 5000), new.captured_at,
          coalesce(new.field_hlc ->> 'notes', lpad(floor(extract(epoch from new.captured_at) * 1000)::bigint::text, 15, '0') || '.000000.server'),
          'legacy', 'owner')
  on conflict (tenant_id, id) do update set
    body = excluded.body,
    edited_at = case when note_entry.body is distinct from excluded.body then now() else note_entry.edited_at end,
    updated_at = now(), version = note_entry.version + 1
  where note_entry.body is distinct from excluded.body and note_entry.deleted_at is null;
  return null;
end $_$;

CREATE FUNCTION public._lc_lead_notes_final() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if btrim(coalesce(new.notes, '')) <> '' and exists (
       select 1 from note_entry where tenant_id = new.tenant_id and id = _lc_legacy_note_id(new.tenant_id, new.id) and deleted_at is not null) then
    new.notes := null;
  end if;
  return new;
end $$;

CREATE FUNCTION public._lc_lead_owner() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $_$
begin
  if new.owner_user_id is null and new.captured_by_principal ~ '^user:[0-9a-f-]{36}$' then
    new.owner_user_id := substr(new.captured_by_principal, 6)::uuid;
  end if;
  if new.owner_label is null then
    new.owner_label := left(coalesce(
      case when new.captured_by_principal ~ '^user:[0-9a-f-]{36}$' then (select coalesce(u.display_name, u.email) from app_user u where u.id = substr(new.captured_by_principal, 6)::uuid) end,
      case when new.captured_by_principal ~ '^apikey:[0-9a-f-]{36}$' then (select k.name from api_key k where k.tenant_id = new.tenant_id and k.id = substr(new.captured_by_principal, 8)::uuid) end,
      new.captured_by), 200);
  end if;
  return new;
end $_$;

CREATE FUNCTION public._lc_lead_person() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if new.deleted_at is not null or new.erased_at is not null then
    new.person_id := null;
    return new;
  end if;
  -- INSERT .. ON CONFLICT DO UPDATE runs the BEFORE INSERT trigger on the proposed row too: an existing
  -- row is resolved by its BEFORE UPDATE (with its current person), never here
  if tg_op = 'INSERT' and exists (select 1 from lead where tenant_id = new.tenant_id and id = new.id) then
    return new;
  end if;
  if tg_op = 'UPDATE' and new.person_id is not null and old.tenant_id = new.tenant_id and old.event_id = new.event_id
     and old.source = new.source and old.contact is not distinct from new.contact and old.raw_qr is not distinct from new.raw_qr
     and old.deleted_at is null and old.erased_at is null then
    return new;  -- nothing that decides the person changed
  end if;
  new.person_id := _lc_person_resolve(new.tenant_id, new.id, new.event_id, new.source, new.contact, new.raw_qr,
                                      case when tg_op = 'UPDATE' and old.tenant_id = new.tenant_id then old.person_id end);
  return new;
end $$;

CREATE FUNCTION public._lc_lead_person_after() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  keys_changed boolean;
  bridged uuid;
begin
  if tg_op = 'DELETE' then
    select survivor into bridged from person_merge where tenant_id = old.tenant_id and bridging_lead = old.id and undone_at is null and created_at < statement_timestamp() limit 1;
    if bridged is not null then perform _lc_person_resplit(old.tenant_id, bridged); else perform _lc_person_refresh(old.tenant_id, old.person_id); end if;
    return null;
  end if;
  if tg_op = 'INSERT' then
    if new.person_id is not null then perform _lc_person_add(new.tenant_id, new.person_id, new); end if;
    return null;
  end if;
  keys_changed := old.contact ->> 'email' is distinct from new.contact ->> 'email' or old.raw_qr is distinct from new.raw_qr
                  or old.source is distinct from new.source or old.event_id is distinct from new.event_id
                  or old.person_id is distinct from new.person_id or old.tenant_id <> new.tenant_id;
  if keys_changed and coalesce(current_setting('lc.person_split', true), '') <> 'on' then
    -- a merge this very statement made does not count (the conversation just bridged; it did not change since)
    select survivor into bridged from person_merge where tenant_id = new.tenant_id and bridging_lead = new.id and undone_at is null and created_at < statement_timestamp() limit 1;
    if bridged is not null then
      perform _lc_person_resplit(new.tenant_id, bridged);
      -- the conversation already left the survivor (new keys, new person): its values go to its new person
      if new.person_id is not null and new.person_id <> bridged then perform _lc_person_add(new.tenant_id, new.person_id, new); end if;
      return null;
    end if;
  end if;
  if old.person_id is distinct from new.person_id or old.tenant_id <> new.tenant_id then
    if old.person_id is not null then perform _lc_person_refresh(old.tenant_id, old.person_id); end if;
    if new.person_id is not null then perform _lc_person_add(new.tenant_id, new.person_id, new); end if;
  elsif new.person_id is not null and (old.contact is distinct from new.contact or old.raw_qr is distinct from new.raw_qr
        or old.source is distinct from new.source or old.event_id is distinct from new.event_id) then
    perform _lc_person_refresh(new.tenant_id, new.person_id);
  end if;
  return null;
end $$;

CREATE FUNCTION public._lc_lead_routing() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  r routing_rule;
  cap uuid;
begin
  if new.owner_source = 'manual' or new.deleted_at is not null then return new; end if;
  if tg_op = 'INSERT' and new.owner_source is null then new.owner_source := 'capture'; end if;
  if not exists (select 1 from routing_rule x where x.tenant_id = new.tenant_id and (x.event_id is null or x.event_id = new.event_id)) then
    return new;
  end if;
  r := _lc_route(new.tenant_id, new.event_id, new.contact);
  if r.id is not null then
    if new.owner_rule_id is distinct from r.id or new.owner_user_id is distinct from r.owner_user_id then
      new.owner_user_id := r.owner_user_id;
      new.owner_label := left(coalesce((select coalesce(u.display_name, u.email) from app_user u where u.id = r.owner_user_id), new.owner_label), 200);
    end if;
    new.owner_source := 'rule';
    new.owner_rule_id := r.id;
  else
    cap := _lc_capturer_owner(new.tenant_id, new.event_id, new.captured_by_principal);
    if cap is not null then
      if new.owner_user_id is distinct from cap then
        new.owner_user_id := cap;
        new.owner_label := left(coalesce((select coalesce(u.display_name, u.email) from app_user u where u.id = cap), new.owner_label), 200);
      end if;
      new.owner_source := 'capture';
    else
      new.owner_source := 'unrouted';
    end if;
    new.owner_rule_id := null;
  end if;
  return new;
end $$;

CREATE FUNCTION public._lc_lead_seat() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
declare
  uid uuid;
  pool uuid;
  held uuid;
begin
  select l.id into pool from licence l
    where l.tenant_id = new.tenant_id and l.kind = 'seat_pool' and l.status in ('active', 'past_due')
      and (l.valid_until is null or l.valid_until > now()) order by l.created_at limit 1;
  if pool is null then return new; end if;
  if new.captured_by_principal like 'user:%' then
    uid := substr(new.captured_by_principal, 6)::uuid;
    select s.licence_id into held from seat_assignment s join licence l on l.tenant_id = s.tenant_id and l.id = s.licence_id
      where s.tenant_id = new.tenant_id and s.user_id = uid and l.kind = 'seat_pool' and l.status in ('active', 'past_due')
        and (l.valid_until is null or l.valid_until > now()) limit 1;
  end if;
  new.seat_licence_id := held;
  new.seat_overage := held is null;
  return new;
end $$;

CREATE FUNCTION public._lc_lead_sync_webhooks() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare v jsonb; ev uuid;
begin
  if new.target <> 'crm' then return null; end if;
  if not exists (select 1 from webhook_subscription w where w.tenant_id = new.tenant_id and w.status = 'active' and w.deleted_at is null) then
    return null;
  end if;
  v := _lc_lead_event_data(new.tenant_id, new.lead_id);
  if v is null then return null; end if;
  ev := (v->>'eventId')::uuid;
  if new.status = 'synced' and (tg_op = 'INSERT' or old.status is distinct from 'synced') then
    perform webhook_emit('lead.synced', new.lead_id::text, ev, v);
  end if;
  if new.status = 'review' and (tg_op = 'INSERT' or old.status is distinct from 'review') then
    perform webhook_emit('lead.review_required', new.lead_id::text, ev, v || '{"reason": "duplicate_review"}');
  end if;
  if new.status = 'error' and new.attempts >= 6 and (tg_op = 'INSERT' or old.status is distinct from 'error' or old.attempts < 6) then
    perform webhook_emit('lead.sync_failed', new.lead_id::text, ev, v || jsonb_build_object('attempts', new.attempts));
  end if;
  return null;
end $$;

CREATE FUNCTION public._lc_lead_webhooks() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare v jsonb;
begin
  if not exists (select 1 from webhook_subscription w where w.tenant_id = new.tenant_id and w.status = 'active' and w.deleted_at is null) then
    return null;
  end if;
  v := _lc_lead_event_data(new.tenant_id, new.id);
  if v is null then return null; end if;  -- deleted (tombstone) or erased before commit
  if tg_op = 'INSERT' then
    perform webhook_emit('lead.created', new.id::text, new.event_id, v);
  end if;
  if new.completed_at is not null and (tg_op = 'INSERT' or old.completed_at is null) then
    perform webhook_emit('lead.completed', new.id::text, new.event_id, v);
  end if;
  if new.status = 'needs_review' and (tg_op = 'INSERT' or old.status is distinct from 'needs_review') then
    perform webhook_emit('lead.review_required', new.id::text, new.event_id, v || '{"reason": "extraction_hold"}');
  end if;
  return null;
end $$;

CREATE FUNCTION public._lc_legacy_note_id(p_tenant uuid, p_lead uuid) RETURNS uuid
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  select _lc_uuid_of('lc-legacy-note:' || p_tenant::text || ':' || p_lead::text)
$$;

CREATE FUNCTION public._lc_mail_ref() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  insert into mail_ref (tenant_id, message_id, lead_id, consent_id, kind, language, recipient_hash)
    values (new.tenant_id, new.id, new.lead_id, new.consent_id, new.kind, new.language, new.recipient_hash) on conflict do nothing;
  return null;
end $$;

CREATE FUNCTION public._lc_member_offboard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  if tg_op = 'DELETE' then
    insert into member_offboarding (tenant_id, user_id, role, event_scopes, grace_until)
      values (old.tenant_id, old.user_id, old.role, old.event_scopes, now() + interval '24 hours')
      on conflict (tenant_id, user_id) do update set role = excluded.role, event_scopes = excluded.event_scopes, removed_at = now(), grace_until = excluded.grace_until;
    perform _lc_session_offboard(old.tenant_id, old.user_id);
    return old;
  end if;
  delete from member_offboarding where tenant_id = new.tenant_id and user_id = new.user_id;
  return new;
end $$;

CREATE FUNCTION public._lc_name_norm(v text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  select nullif(translate(lower(btrim(coalesce(v, ''), E' \t\n\r\f\v')), '.', ''), '')
$$;

CREATE FUNCTION public._lc_names_compatible(f1 text, l1 text, f2 text, l2 text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  select (_lc_name_norm(l1) is null or _lc_name_norm(l2) is null or _lc_name_norm(l1) = _lc_name_norm(l2))
     and (_lc_name_norm(f1) is null or _lc_name_norm(f2) is null or _lc_name_norm(f1) = _lc_name_norm(f2)
          or (length(_lc_name_norm(f1)) = 1 and left(_lc_name_norm(f2), 1) = _lc_name_norm(f1))
          or (length(_lc_name_norm(f2)) = 1 and left(_lc_name_norm(f1), 1) = _lc_name_norm(f2)))
$$;

CREATE FUNCTION public._lc_norm_company(p text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  select nullif(btrim(regexp_replace(regexp_replace(lower(coalesce(p, '')), '\m(gmbh|ag|kg|se|ug|co|inc|ltd|llc|mbh|kgaa|ohg|gbr|bv|nv|sa|sarl|srl|spa)\M\.?', ' ', 'g'), '[^a-z0-9äöüß]+', ' ', 'g')), '')
$$;

CREATE FUNCTION public._lc_norm_domain(p text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $_$
  select nullif(regexp_replace(regexp_replace(lower(btrim(coalesce(p, ''))), '^(https?://)?(www\.)?', ''), '[/:?#].*$', ''), '')
$_$;

CREATE FUNCTION public._lc_norm_text(v text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  select nullif(btrim(v, E' \t\n\r\f\v'), '')
$$;

CREATE FUNCTION public._lc_note_crm_push() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  v_ns text := coalesce(nullif(current_setting('app.job_ns', true), ''), 'lf');
  v_status text;
  v_trace text;
  v_key text;
begin
  select s.status, l.trace_id into v_status, v_trace
    from lead_sync s join lead l on l.tenant_id = s.tenant_id and l.id = s.lead_id
    where s.tenant_id = new.tenant_id and s.lead_id = new.lead_id and s.target = 'crm'
      and l.completed_at is not null and l.deleted_at is null and l.erased_at is null;
  if v_status is null then return null; end if;
  -- every change bumps the counter (a running push compares it under a row lock)
  update lead_sync set notes_rev = notes_rev + 1 where tenant_id = new.tenant_id and lead_id = new.lead_id and target = 'crm';
  if v_status = 'synced' then
    v_key := v_ns || '.lead:' || new.tenant_id::text || ':' || new.lead_id::text;
    begin
      perform graphile_worker.lc_add_job(v_ns || '.crm.push', json_build_object('tenantId', new.tenant_id, 'leadId', new.lead_id, 'traceId', v_trace), v_key, null, 6, v_key);
    exception when insufficient_privilege then
      return null; -- maintenance roles: the counter moved; the next push of the conversation writes it
    end;
    update lead_sync set status = 'pending', reason = null, updated_at = now()
      where tenant_id = new.tenant_id and lead_id = new.lead_id and target = 'crm' and status = 'synced';
  end if;
  return null;
end $$;

CREATE FUNCTION public._lc_note_erase_conflicts() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  delete from conflict_log where tenant_id = old.tenant_id and entity = 'note_entry' and entity_id = old.id;
  return old;
end $$;

CREATE FUNCTION public._lc_note_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  if (new.tenant_id, new.id, new.author_principal, new.author_user_id, new.created_at, new.hlc, new.origin)
     is distinct from (old.tenant_id, old.id, old.author_principal, old.author_user_id, old.created_at, old.hlc, old.origin) then
    raise exception 'note_entry: author, time, order and origin of an entry never change' using errcode = 'check_violation';
  end if;
  if old.deleted_at is not null and (new.body, new.deleted_at, new.lead_id, new.visibility, new.edited_at, new.field_hlc)
     is distinct from (old.body, old.deleted_at, old.lead_id, old.visibility, old.edited_at, old.field_hlc) then
    raise exception 'note_entry: a deleted entry is final' using errcode = 'check_violation';
  end if;
  return new;
end $$;

CREATE FUNCTION public._lc_notice_schedule() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $_$
declare
  v_ns text := coalesce(nullif(current_setting('app.job_ns', true), ''), 'lf');
begin
  if new.erased_at is not null or new.completed_at is null then return null; end if;
  if tg_op = 'UPDATE' and old.completed_at is not null then return null; end if;
  if nullif(trim(coalesce(new.contact ->> 'email', '')), '') is null then return null; end if;
  if coalesce(new.consent ->> 'marketingEmail', 'false') = 'true' then return null; end if;
  if not exists (select 1 from mail_policy where tenant_id = new.tenant_id and notice_mail) then return null; end if;
  if v_ns !~ '^[a-z0-9]{1,32}$' then v_ns := 'lf'; end if;
  perform graphile_worker.lc_add_job(v_ns || '.mail.notice', json_build_object('tenantId', new.tenant_id, 'leadId', new.id),
    null, now(), 5, v_ns || '.notice.' || new.id);
  return null;
end $_$;

CREATE FUNCTION public._lc_owner_crm_pending() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  update lead_sync set edited_fields = (select array_agg(distinct f) from unnest(coalesce(edited_fields, '{}') || array['@owner']) f)
    where tenant_id = new.tenant_id and lead_id = new.id and target = 'crm' and status <> 'synced'
      -- only a conversation that already reached the CRM (its activity exists); before that the push carries the owner anyway
      and exists (select 1 from crm_link c where c.tenant_id = new.tenant_id and c.idem_key = new.id::text || ':activity' and c.committed_at is not null);
  return null;
end $$;

CREATE FUNCTION public._lc_owner_crm_push() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  v_ns text := coalesce(nullif(current_setting('app.job_ns', true), ''), 'lf');
  v_key text := v_ns || '.lead:' || new.tenant_id::text || ':' || new.id::text;
begin
  if new.completed_at is null or new.deleted_at is not null or new.erased_at is not null then return null; end if;
  if not exists (select 1 from lead_sync s where s.tenant_id = new.tenant_id and s.lead_id = new.id and s.target = 'crm' and s.status = 'synced') then
    -- not yet in the CRM: the pending push carries the new owner anyway
    return null;
  end if;
  begin
    perform graphile_worker.lc_add_job(v_ns || '.crm.push', json_build_object('tenantId', new.tenant_id, 'leadId', new.id, 'traceId', new.trace_id), v_key, null, 6, v_key);
  exception when insufficient_privilege then
    return null;
  end;
  update lead_sync set status = 'pending', reason = null, updated_at = now(),
    edited_fields = (select array_agg(distinct f) from unnest(coalesce(edited_fields, '{}') || array['@owner']) f)
    where tenant_id = new.tenant_id and lead_id = new.id and target = 'crm';
  delete from crm_link where tenant_id = new.tenant_id and idem_key in (new.id::text || ':person', new.id::text || ':organization');
  return null;
end $$;

CREATE TABLE public.lead (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL,
    event_id uuid NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    source text NOT NULL,
    contact jsonb DEFAULT '{}'::jsonb NOT NULL,
    answers jsonb DEFAULT '{}'::jsonb NOT NULL,
    consent jsonb,
    notes text,
    captured_by text NOT NULL,
    captured_by_principal text NOT NULL,
    captured_at timestamp with time zone NOT NULL,
    completed_at timestamp with time zone,
    card_image text,
    raw_qr text,
    score_override jsonb,
    trace_id text NOT NULL,
    content_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    field_hlc jsonb DEFAULT '{}'::jsonb NOT NULL,
    conflicts integer DEFAULT 0 NOT NULL,
    score integer,
    score_version text,
    crm_status text,
    crm_reason text,
    ocr_text text,
    locale text,
    extraction_attempts integer DEFAULT 0 NOT NULL,
    review_reasons text[] DEFAULT '{}'::text[] NOT NULL,
    erased_at timestamp with time zone,
    seat_licence_id uuid,
    seat_overage boolean DEFAULT false NOT NULL,
    rev bigint DEFAULT 0 NOT NULL,
    change_xid xid8,
    person_id uuid,
    rating text,
    contact_type text,
    intention text,
    owner_user_id uuid,
    owner_label text,
    visitor_language text,
    captured_device text,
    attached_to uuid,
    owner_source text,
    owner_rule_id uuid,
    card_image_sealed bytea,
    handed_by_user_id uuid,
    handed_by_label text,
    handed_at timestamp with time zone,
    handover_note_id uuid,
    CONSTRAINT lead_captured_device_check CHECK ((captured_device ~ '^[A-Za-z0-9_-]{1,64}$'::text)),
    CONSTRAINT lead_contact_type_check CHECK ((contact_type = ANY (ARRAY['customer'::text, 'prospect'::text, 'competitor'::text, 'applicant'::text, 'press'::text, 'other'::text]))),
    CONSTRAINT lead_handed_by_label_check CHECK ((length(handed_by_label) <= 200)),
    CONSTRAINT lead_intention_check CHECK ((length(intention) <= 500)),
    CONSTRAINT lead_owner_label_check CHECK ((length(owner_label) <= 200)),
    CONSTRAINT lead_owner_source_check CHECK ((owner_source = ANY (ARRAY['capture'::text, 'rule'::text, 'unrouted'::text, 'manual'::text]))),
    CONSTRAINT lead_rating_check CHECK ((rating ~ '^[A-Za-z0-9_-]{1,32}$'::text)),
    CONSTRAINT lead_score_check CHECK (((score >= 0) AND (score <= 100))),
    CONSTRAINT lead_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'captured'::text, 'enriched'::text, 'reviewed'::text, 'synced'::text, 'discarded'::text, 'needs_review'::text]))),
    CONSTRAINT lead_visitor_language_check CHECK ((visitor_language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{1,8})*$'::text))
);

ALTER TABLE ONLY public.lead FORCE ROW LEVEL SECURITY;

COMMENT ON COLUMN public.lead.card_image_sealed IS 'card image (data URL) sealed with the tenant key after the CRM push; cleared by retention and erasure';

COMMENT ON COLUMN public.lead.handed_at IS 'the last hand-over of this conversation to its current owner (phone or console); null = never handed over';

CREATE FUNCTION public._lc_person_add(p_tenant uuid, p_person uuid, l public.lead) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  e text := lower(_lc_norm_text(l.contact ->> 'email'));
  b text := case when l.source = 'badge' and _lc_norm_text(l.raw_qr) is not null then l.event_id::text || ':' || _lc_norm_text(l.raw_qr) end;
  f text := _lc_norm_text(l.contact ->> 'firstName');
  n text := _lc_norm_text(l.contact ->> 'lastName');
  c text := _lc_norm_text(l.contact ->> 'company');
  ph text := _lc_norm_text(l.contact ->> 'phone');
  mo text := _lc_norm_text(l.contact ->> 'mobile');
  named boolean := coalesce(f, n) is not null;
begin
  -- the common case (a known visitor again) writes nothing: the person already holds every value;
  -- a conversation with a name sets the name as a pair (never first name of one, last name of another)
  update person p set
    first_name = case when named then f else p.first_name end, last_name = case when named then n else p.last_name end,
    company = coalesce(c, p.company),
    emails = case when e is null or e = any(p.emails) then p.emails else array(select unnest(p.emails || e) order by 1) end,
    phones = case when (ph is null or ph = any(p.phones)) and (mo is null or mo = any(p.phones)) then p.phones
                  else array(select distinct v from unnest(p.phones || array[ph, mo]) v where v is not null order by 1) end,
    badge_ids = case when b is null or b = any(p.badge_ids) then p.badge_ids else array(select unnest(p.badge_ids || b) order by 1) end,
    updated_at = now()
  where p.tenant_id = p_tenant and p.id = p_person
    and not ((not named or (f is not distinct from p.first_name and n is not distinct from p.last_name)) and (c is null or c is not distinct from p.company)
             and (e is null or e = any(p.emails)) and (ph is null or ph = any(p.phones)) and (mo is null or mo = any(p.phones)) and (b is null or b = any(p.badge_ids)));
end $$;

CREATE FUNCTION public._lc_person_keys(p_tenant uuid, p_event uuid, p_source text, p_contact jsonb, p_raw_qr text) RETURNS TABLE(key text, kind text)
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
  select encode(sha256(convert_to('email:' || e, 'UTF8')), 'hex'), 'email'
    from (select lower(_lc_norm_text(p_contact ->> 'email')) as e) x where e like '%_@_%' and not _lc_is_role_address(p_tenant, e)
  union
  select encode(sha256(convert_to('badge:' || p_event::text || ':' || b, 'UTF8')), 'hex'), 'badge'
    from (select _lc_norm_text(p_raw_qr) as b) y where p_source = 'badge' and b is not null
$$;

CREATE FUNCTION public._lc_person_lock(p_tenant uuid, keys text[]) RETURNS void
    LANGUAGE plpgsql
    AS $$
declare b integer;
begin
  if current_setting('lc.person_bulk', true) = 'on' then return; end if;  -- the backfill holds a table lock
  for b in select distinct abs(hashtext(k)) % 64 from unnest(keys) k order by 1 loop
    perform pg_advisory_xact_lock(hashtextextended(p_tenant::text || ':pk:' || b::text, 727700));
  end loop;
end $$;

CREATE FUNCTION public._lc_person_refresh(p_tenant uuid, p_person uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if p_person is null then return; end if;
  if not exists (select 1 from lead where tenant_id = p_tenant and person_id = p_person) then
    delete from person where tenant_id = p_tenant and id = p_person;  -- keys cascade
    return;
  end if;
  update person p set
    first_name = x.first_name, last_name = x.last_name, company = x.company,
    emails = x.emails, phones = x.phones, badge_ids = x.badge_ids, updated_at = now()
  from (
    select
      -- the name as ONE conversation holds it (the newest with a name), never mixed field by field
      (select _lc_norm_text(n.contact ->> 'firstName') from lead n where n.tenant_id = p_tenant and n.person_id = p_person
         and coalesce(_lc_norm_text(n.contact ->> 'firstName'), _lc_norm_text(n.contact ->> 'lastName')) is not null order by n.captured_at desc, n.id limit 1) as first_name,
      (select _lc_norm_text(n.contact ->> 'lastName') from lead n where n.tenant_id = p_tenant and n.person_id = p_person
         and coalesce(_lc_norm_text(n.contact ->> 'firstName'), _lc_norm_text(n.contact ->> 'lastName')) is not null order by n.captured_at desc, n.id limit 1) as last_name,
      (select _lc_norm_text(n.contact ->> 'company') from lead n where n.tenant_id = p_tenant and n.person_id = p_person
         and _lc_norm_text(n.contact ->> 'company') is not null order by n.captured_at desc, n.id limit 1) as company,
      coalesce(array(select distinct lower(_lc_norm_text(l2.contact ->> 'email')) from lead l2 where l2.tenant_id = p_tenant and l2.person_id = p_person and _lc_norm_text(l2.contact ->> 'email') is not null order by 1), '{}') as emails,
      coalesce(array(select distinct v from lead l2, lateral (values (_lc_norm_text(l2.contact ->> 'phone')), (_lc_norm_text(l2.contact ->> 'mobile'))) ph(v)
                     where l2.tenant_id = p_tenant and l2.person_id = p_person and v is not null order by 1), '{}') as phones,
      coalesce(array(select distinct l2.event_id::text || ':' || _lc_norm_text(l2.raw_qr) from lead l2 where l2.tenant_id = p_tenant and l2.person_id = p_person and l2.source = 'badge' and _lc_norm_text(l2.raw_qr) is not null order by 1), '{}') as badge_ids
  ) x
  where p.tenant_id = p_tenant and p.id = p_person
    and (p.first_name, p.last_name, p.company, p.emails, p.phones, p.badge_ids) is distinct from (x.first_name, x.last_name, x.company, x.emails, x.phones, x.badge_ids);
  -- keys no live conversation of this person holds any more (an e-mail corrected, a conversation erased):
  -- derived from the recomputed arrays, so no conversation is hashed again
  delete from person_key pk using person p where p.tenant_id = p_tenant and p.id = p_person and pk.tenant_id = p_tenant and pk.person_id = p_person
    and pk.key <> all(array(select encode(sha256(convert_to('email:' || e, 'UTF8')), 'hex') from unnest(p.emails) e where e like '%_@_%'
                            union all
                            select encode(sha256(convert_to('badge:' || b, 'UTF8')), 'hex') from unnest(p.badge_ids) b));
end $$;

CREATE FUNCTION public._lc_person_resolve(p_tenant uuid, p_lead uuid, p_event uuid, p_source text, p_contact jsonb, p_raw_qr text, p_current uuid) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  keys text[];
  keys0 text[];
  kinds0 text[];
  claimed integer;
  ok uuid[];
  v_survivor uuid;
  r record;
  o uuid;
  f text := p_contact ->> 'firstName';
  l text := p_contact ->> 'lastName';
  e text;
  bq text;
  pf text;
  pl text;
  origin text := coalesce(nullif(current_setting('lc.person_origin', true), ''), 'live');
begin
  -- the 0..2 keys, computed inline (hot path; same rule as _lc_person_keys)
  e := lower(_lc_norm_text(p_contact ->> 'email'));
  bq := case when p_source = 'badge' then _lc_norm_text(p_raw_qr) end;
  keys0 := '{}';
  kinds0 := '{}';
  if bq is not null then
    keys0 := keys0 || encode(sha256(convert_to('badge:' || p_event::text || ':' || bq, 'UTF8')), 'hex');
    kinds0 := kinds0 || 'badge'::text;
  end if;
  if e like '%_@_%' and not _lc_is_role_address(p_tenant, e) then
    keys0 := keys0 || encode(sha256(convert_to('email:' || e, 'UTF8')), 'hex');
    kinds0 := kinds0 || 'email'::text;
  end if;
  -- fast path, no lock: every key already belongs to one person with a compatible name (rescans).
  -- Claimed keys are never blocked (a blocked key is removed from person_key).
  if cardinality(keys0) > 0 then
    select array_agg(distinct pk.person_id), count(*), min(p.first_name), min(p.last_name) into ok, claimed, pf, pl
      from person_key pk join person p on p.tenant_id = pk.tenant_id and p.id = pk.person_id
      where pk.tenant_id = p_tenant and pk.key = any(keys0);
    if claimed = cardinality(keys0) and cardinality(ok) = 1 and _lc_names_compatible(f, l, pf, pl) then
      return ok[1];
    end if;
    -- the escape from a block. An e-mail key blocked for two incompatible names is lifted once no
    -- live conversation with that address contradicts another one any more (a typo fixed, the offending
    -- conversation erased or discarded): every other live conversation with the address has names compatible
    -- with this one's and with each other's. A shared mailbox of two real people stays blocked.
    if e like '%_@_%' and exists (select 1 from person_key_block b where b.tenant_id = p_tenant and b.key = encode(sha256(convert_to('email:' || e, 'UTF8')), 'hex'))
       and not exists (
         select 1 from lead x where x.tenant_id = p_tenant and x.id <> p_lead and x.deleted_at is null and x.erased_at is null and x.status <> 'discarded'
            and lower(_lc_norm_text(x.contact ->> 'email')) = e
            and not _lc_names_compatible(f, l, x.contact ->> 'firstName', x.contact ->> 'lastName'))
       and not exists (
         select 1 from lead x join lead y on y.tenant_id = x.tenant_id and y.id > x.id
          where x.tenant_id = p_tenant and x.id <> p_lead and y.id <> p_lead
            and x.deleted_at is null and x.erased_at is null and x.status <> 'discarded'
            and y.deleted_at is null and y.erased_at is null and y.status <> 'discarded'
            and lower(_lc_norm_text(x.contact ->> 'email')) = e and lower(_lc_norm_text(y.contact ->> 'email')) = e
            and not _lc_names_compatible(x.contact ->> 'firstName', x.contact ->> 'lastName', y.contact ->> 'firstName', y.contact ->> 'lastName')) then
      delete from person_key_block b where b.tenant_id = p_tenant and b.key = encode(sha256(convert_to('email:' || e, 'UTF8')), 'hex');
      -- the block had taken the key from its person: give it back to the person of the earliest live
      -- conversation with the address, so this one (and later ones) join that person again
      insert into person_key (tenant_id, key, kind, person_id)
        select p_tenant, encode(sha256(convert_to('email:' || e, 'UTF8')), 'hex'), 'email', x.person_id from lead x
         where x.tenant_id = p_tenant and x.id <> p_lead and x.person_id is not null and x.deleted_at is null and x.erased_at is null and x.status <> 'discarded'
           and lower(_lc_norm_text(x.contact ->> 'email')) = e
         order by x.captured_at, x.id limit 1
        on conflict (tenant_id, key) do nothing;
    end if;
    if exists (select 1 from person_key_block b where b.tenant_id = p_tenant and b.key = any(keys0)) then
      select coalesce(array_agg(k0 order by k0), '{}'), coalesce(array_agg(k1 order by k0), '{}') into keys0, kinds0
        from unnest(keys0, kinds0) u(k0, k1) where not exists (select 1 from person_key_block b where b.tenant_id = p_tenant and b.key = u.k0);
    end if;
  end if;
  keys := keys0;
  perform _lc_person_lock(p_tenant, keys);
  ok := '{}';
  for r in select pk.key, pk.kind, pk.person_id, _lc_names_compatible(f, l, p.first_name, p.last_name) as compatible
           from person_key pk join person p on p.tenant_id = pk.tenant_id and p.id = pk.person_id
           where pk.tenant_id = p_tenant and pk.key = any(keys) loop
    if r.compatible then
      if not r.person_id = any(ok) then ok := ok || r.person_id; end if;
    else
      -- weaker than key + compatible name: a review suggestion; an address with two names stops being a key
      insert into person_suggestion (tenant_id, lead_id, person_id, reason, key_kind)
        values (p_tenant, p_lead, r.person_id, 'name_mismatch', r.kind) on conflict do nothing;
      if r.kind = 'email' then
        insert into person_key_block (tenant_id, key, reason) values (p_tenant, r.key, 'names') on conflict do nothing;
        delete from person_key where tenant_id = p_tenant and key = r.key;
      end if;
      keys := array_remove(keys, r.key);
    end if;
  end loop;
  if cardinality(ok) = 0 then
    -- no compatible claimed key: a conversation without any key keeps its current person (sticky); one whose
    -- keys changed to unknown ones gets a new person (a corrected scan leaves the old person)
    if p_current is not null and cardinality(keys0) = 0 and exists (select 1 from person where tenant_id = p_tenant and id = p_current) then
      v_survivor := p_current;
    else
      v_survivor := _lc_uuid_of('lc-person:' || p_tenant::text || ':' || p_lead::text);
      insert into person (tenant_id, id, origin) values (p_tenant, v_survivor, origin) on conflict do nothing;
      if not found then
        v_survivor := gen_random_uuid();
        insert into person (tenant_id, id, origin) values (p_tenant, v_survivor, origin);
      end if;
    end if;
  elsif cardinality(ok) = 1 then
    v_survivor := ok[1];
  else
    select p.id into v_survivor from person p where p.tenant_id = p_tenant and p.id = any(ok) order by p.created_at, p.id limit 1;
    -- bridging conversation with compatible names: merge into the oldest, recorded so it can be split again
    foreach o in array ok loop
      if o <> v_survivor then
        update person_key set person_id = v_survivor where tenant_id = p_tenant and person_id = o;
        update lead set person_id = v_survivor where tenant_id = p_tenant and person_id = o and id <> p_lead;
        update person_merge set survivor = v_survivor where tenant_id = p_tenant and survivor = o and undone_at is null;
        insert into person_merge (tenant_id, survivor, absorbed, bridging_lead, created_at) values (p_tenant, v_survivor, o, p_lead, clock_timestamp());
        if o is distinct from p_current then
          delete from person where tenant_id = p_tenant and id = o;
        end if;
      end if;
    end loop;
  end if;
  insert into person_key (tenant_id, key, kind, person_id)
    select p_tenant, u.key, u.kind, v_survivor from unnest(keys0, kinds0) as u(key, kind) where u.key = any(keys)
    on conflict (tenant_id, key) do nothing;
  return v_survivor;
end $$;

CREATE FUNCTION public._lc_person_resplit(p_tenant uuid, p_person uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $$
declare
  ids uuid[];
  i uuid;
begin
  update person_merge set undone_at = now() where tenant_id = p_tenant and survivor = p_person and undone_at is null;
  select coalesce(array_agg(id order by captured_at, id), '{}') into ids from lead where tenant_id = p_tenant and person_id = p_person;
  perform set_config('lc.person_split', 'on', true);
  delete from person_key where tenant_id = p_tenant and person_id = p_person;
  update lead set person_id = null where tenant_id = p_tenant and person_id = p_person;
  delete from person where tenant_id = p_tenant and id = p_person;
  foreach i in array ids loop
    update lead l set person_id = _lc_person_resolve(l.tenant_id, l.id, l.event_id, l.source, l.contact, l.raw_qr, null)
      where l.tenant_id = p_tenant and l.id = i and l.deleted_at is null and l.erased_at is null;
  end loop;
  perform set_config('lc.person_split', '', true);
end $$;

CREATE FUNCTION public._lc_push_token_member() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  delete from push_token where tenant_id = old.tenant_id and user_id = old.user_id;
  return old;
end $$;

CREATE FUNCTION public._lc_push_token_session() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare prev text := current_setting('app.tenant_id', true);
begin
  if new.bound_tenant is not null and ((new.revoked_at is not null and old.revoked_at is null) or (new.upload_only and not coalesce(old.upload_only, false))) then
    perform set_config('app.tenant_id', new.bound_tenant::text, true);
    delete from push_token where tenant_id = new.bound_tenant and session_id = new.id;
    perform set_config('app.tenant_id', coalesce(prev, ''), true);
  end if;
  return new;
end $$;

CREATE FUNCTION public._lc_push_token_wipe() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if new.wipe_requested_at is not null and old.wipe_requested_at is null then
    delete from push_token where tenant_id = new.tenant_id and device_id = new.id;
  end if;
  return new;
end $$;

CREATE FUNCTION public._lc_reroute(p_tenant uuid, p_event uuid) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  n integer := 0;
  x record;
  r routing_rule;
  has_rules boolean;
  cap uuid;
begin
  for x in select l.id, l.event_id, l.contact, l.owner_user_id, l.owner_rule_id, l.owner_source, l.captured_by_principal from lead l
           where l.tenant_id = p_tenant and (p_event is null or l.event_id = p_event) and l.deleted_at is null and l.erased_at is null
             and coalesce(l.owner_source, 'capture') <> 'manual' loop
    has_rules := exists (select 1 from routing_rule z where z.tenant_id = p_tenant and (z.event_id is null or z.event_id = x.event_id));
    r := case when has_rules then _lc_route(p_tenant, x.event_id, x.contact) else null end;
    cap := case when has_rules and r.id is null then _lc_capturer_owner(p_tenant, x.event_id, x.captured_by_principal) end;
    if r.id is not null and (x.owner_rule_id is distinct from r.id or x.owner_user_id is distinct from r.owner_user_id) then
      update lead set owner_user_id = r.owner_user_id, owner_rule_id = r.id, owner_source = 'rule',
        owner_label = left(coalesce((select coalesce(u.display_name, u.email) from app_user u where u.id = r.owner_user_id), owner_label), 200), updated_at = now()
        where tenant_id = p_tenant and id = x.id;
      n := n + 1;
    elsif r.id is null and has_rules and cap is not null and (coalesce(x.owner_source, 'capture') <> 'capture' or x.owner_user_id is distinct from cap) then
      update lead set owner_user_id = cap, owner_rule_id = null, owner_source = 'capture',
        owner_label = left(coalesce((select coalesce(u.display_name, u.email) from app_user u where u.id = cap), owner_label), 200), updated_at = now()
        where tenant_id = p_tenant and id = x.id;
      n := n + 1;
    elsif r.id is null and has_rules and cap is null and coalesce(x.owner_source, 'capture') <> 'unrouted' then
      update lead set owner_source = 'unrouted', owner_rule_id = null, updated_at = now() where tenant_id = p_tenant and id = x.id;
      n := n + 1;
    elsif not has_rules and x.owner_source in ('rule', 'unrouted') then
      update lead set owner_source = 'capture', owner_rule_id = null, updated_at = now() where tenant_id = p_tenant and id = x.id;
    end if;
  end loop;
  return n;
end $$;

CREATE FUNCTION public._lc_rev() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if tg_op = 'UPDATE' then
    new.rev := old.rev;
    new.change_xid := old.change_xid;
    if row(new.*) is not distinct from row(old.*) then return new; end if;
  end if;
  new.rev := nextval('lead_rev_seq');
  new.change_xid := pg_current_xact_id();
  return new;
end $$;

CREATE FUNCTION public._lc_role_local_parts() RETURNS text[]
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  select array['info', 'sales', 'office', 'kontakt', 'contact', 'hello', 'hallo', 'marketing', 'team', 'mail', 'service', 'support',
               'vertrieb', 'einkauf', 'noreply', 'no-reply', 'donotreply', 'admin', 'buero', 'büro', 'post', 'anfrage', 'anfragen',
               'presse', 'press', 'jobs', 'karriere', 'career', 'careers', 'hr', 'bewerbung', 'empfang', 'zentrale', 'reception',
               'order', 'orders', 'bestellung', 'billing', 'invoice', 'rechnung', 'buchhaltung', 'accounting', 'mailbox', 'general',
               'enquiries', 'inquiries', 'info.de', 'events', 'messe', 'webmaster', 'kundenservice', 'customerservice', 'help']
$$;

CREATE TABLE public.routing_rule (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid,
    kind text NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    match jsonb NOT NULL,
    owner_user_id uuid NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT routing_rule_kind_check CHECK ((kind = ANY (ARRAY['key_account'::text, 'postcode'::text, 'country'::text]))),
    CONSTRAINT routing_rule_match_check CHECK (((jsonb_typeof(match) = 'object'::text) AND (length((match)::text) <= 20000)))
);

ALTER TABLE ONLY public.routing_rule FORCE ROW LEVEL SECURITY;

CREATE FUNCTION public._lc_route(p_tenant uuid, p_event uuid, p_contact jsonb) RETURNS public.routing_rule
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
  with c as (
    select _lc_norm_company(p_contact ->> 'company') as company,
           _lc_norm_domain(coalesce(nullif(split_part(coalesce(p_contact ->> 'email', ''), '@', 2), ''), p_contact ->> 'website')) as domain,
           _lc_norm_domain(p_contact ->> 'website') as web,
           regexp_replace(coalesce(p_contact ->> 'zip', ''), '[^0-9A-Za-z]', '', 'g') as zip,
           _lc_country_code(p_contact ->> 'country') as country
  )
  select r.* from routing_rule r, c
  where r.tenant_id = p_tenant and (r.event_id is null or r.event_id = p_event)
    -- the owner must have access to THIS conversation's event (scopes may shrink after the rule
    -- was saved); read-only roles never own conversations
    and exists (select 1 from membership m where m.tenant_id = r.tenant_id and m.user_id = r.owner_user_id
                and m.role in ('owner', 'admin', 'event_manager', 'booth_staff', 'expert')
                and (m.role in ('owner', 'admin') or m.event_scopes is null or p_event = any(m.event_scopes)))
    and case r.kind
      when 'key_account' then
        (c.company is not null and (r.match -> 'names') ? c.company)
        or (c.domain is not null and (r.match -> 'domains') ? c.domain)
        or (c.web is not null and (r.match -> 'domains') ? c.web)
      when 'postcode' then
        c.zip <> '' and length(c.zip) = length(r.match ->> 'from')
        and c.zip between (r.match ->> 'from') and (r.match ->> 'to')
        -- a postcode rule applies only when the country is known (events carry no country)
        and c.country is not null and (r.match ->> 'country' is null or c.country = r.match ->> 'country')
      when 'country' then c.country is not null and (r.match -> 'countries') ? c.country
      else false end
  order by case r.kind when 'key_account' then 0 when 'postcode' then 1 else 2 end, (r.event_id is null), r.position, r.created_at
  limit 1
$$;

CREATE FUNCTION public._lc_session_offboard(p_tenant uuid, p_user uuid) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ update auth_session s set upload_only = true from app_user u
        where u.id = p_user and s.issuer = u.issuer and s.subject = u.subject and s.bound_tenant = p_tenant and s.revoked_at is null $$;

CREATE FUNCTION public._lc_session_upload_only_since() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if new.upload_only and not coalesce(old.upload_only, false) then new.upload_only_since := coalesce(new.upload_only_since, now()); end if;
  return new;
end $$;

CREATE FUNCTION public._lc_team_mentions(p_tenant uuid, p_lead uuid, p_ids uuid[]) RETURNS uuid[]
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
  select coalesce(array_agg(distinct m.user_id), '{}') from lead l join membership m on m.tenant_id = l.tenant_id
   where l.tenant_id = p_tenant and l.id = p_lead and m.user_id = any(coalesce(p_ids, '{}'))
     and m.role in ('booth_staff', 'expert', 'event_manager') and (m.event_scopes is null or l.event_id = any(m.event_scopes))
     and m.pending_since is null and (m.access_until is null or m.access_until > now())
$$;

CREATE FUNCTION public._lc_ts(v text, fallback timestamp with time zone) RETURNS timestamp with time zone
    LANGUAGE plpgsql STABLE
    AS $$
begin
  if v is null or v !~ '^\d{4}-\d{2}-\d{2}' then return fallback; end if;
  return v::timestamptz;
exception when others then
  return fallback;
end $$;

CREATE FUNCTION public._lc_usage_crm_push() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  if new.target = 'crm' and new.status = 'synced' and (tg_op = 'INSERT' or old.status is distinct from 'synced') then
    insert into usage_event (tenant_id, meter, quantity, event_id, source_id, occurred_at)
      select new.tenant_id, 'crm.push', 1, l.event_id, new.lead_id::text, now()
      from lead l where l.tenant_id = new.tenant_id and l.id = new.lead_id
      on conflict (tenant_id, meter, source_id) do nothing;
  end if;
  return null;
end $$;

CREATE FUNCTION public._lc_usage_lead() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  if new.completed_at is not null and (tg_op = 'INSERT' or old.completed_at is null) then
    insert into usage_event (tenant_id, meter, quantity, event_id, source_id, occurred_at)
      values (new.tenant_id, 'lead.captured', 1, new.event_id, new.id::text, now())
      on conflict (tenant_id, meter, source_id) do nothing;
  end if;
  return null;
end $$;

CREATE FUNCTION public._lc_uuid_of(name text) RETURNS uuid
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  select (substr(h, 1, 12) || '8' || substr(h, 14, 3) || substr('89ab', (get_byte(decode(substr(h, 17, 2), 'hex'), 0) % 4) + 1, 1) || substr(h, 18, 15))::uuid
  from (select md5(name) as h) x
$$;

CREATE FUNCTION public._lc_webhook_creator_ok(p_tenant uuid, p_created_by text, p_type text) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $_$
  select case
    when p_created_by ~ '^apikey:[0-9a-f-]{36}$' then exists (
      select 1 from api_key k
      where k.tenant_id = p_tenant and k.id = substr(p_created_by, 8)::uuid and k.revoked_at is null and k.expires_at > now()
        and 'webhook.manage' = any(k.scopes)
        and (case when p_type like 'lead.%' then 'lead.read' when p_type = 'export.ready' then 'lead.export' else 'webhook.read' end) = any(k.scopes))
    when p_created_by ~ '^user:[0-9a-f-]{36}$' then exists (
      select 1 from membership m where m.tenant_id = p_tenant and m.user_id = substr(p_created_by, 6)::uuid and m.role in ('owner', 'admin'))
    else false
  end
$_$;

CREATE FUNCTION public.app_tenant() RETURNS uuid
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$ select nullif(current_setting('app.tenant_id', true), '')::uuid $$;

CREATE FUNCTION public.auth_api_key(p_id uuid, p_secret_hash text) RETURNS TABLE(tenant_id uuid, scopes text[], event_scopes uuid[], name text, expires_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
    select k.tenant_id, k.scopes, k.event_scopes, k.name, k.expires_at
    from api_key k
    where k.id = p_id and k.secret_hash = p_secret_hash
      and k.revoked_at is null and k.expires_at > now()
  $$;

CREATE FUNCTION public.auth_api_key_active(p_id uuid) RETURNS TABLE(tenant_id uuid, scopes text[], event_scopes uuid[], name text, expires_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
    select k.tenant_id, k.scopes, k.event_scopes, k.name, k.expires_at
    from api_key k
    where k.id = p_id and k.revoked_at is null and k.expires_at > now()
  $$;

CREATE FUNCTION public.auth_drain_cutoff(p_tenant uuid, p_user uuid, p_session uuid) RETURNS timestamp with time zone
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  select least(
    (select o.removed_at from member_offboarding o where o.tenant_id = p_tenant and o.user_id = p_user
       and not exists (select 1 from membership m where m.tenant_id = p_tenant and m.user_id = p_user)),
    (select m.access_until from membership m where m.tenant_id = p_tenant and m.user_id = p_user and m.access_until <= now()),
    (select s.upload_only_since from auth_session s where s.id = p_session and s.upload_only))
$$;

CREATE FUNCTION public.auth_invite_tenant(p_id uuid, p_hash text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ select tenant_id from invite where id = p_id and secret_hash = p_hash $$;

CREATE FUNCTION public.auth_join_tenant(p_id uuid, p_hash text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ select tenant_id from join_code where id = p_id and secret_hash = p_hash $$;

CREATE FUNCTION public.auth_link_consume(p_id uuid, p_hash text) RETURNS TABLE(email text, purpose text, outcome text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  declare r sign_in_link;
  begin
    select * into r from sign_in_link l where l.id = p_id and l.secret_hash = p_hash for update;
    if not found then return query select null::text, null::text, 'unknown'::text; return; end if;
    if r.used_at is not null then return query select r.email, r.purpose, 'used'::text; return; end if;
    if r.expires_at <= now() then return query select r.email, r.purpose, 'expired'::text; return; end if;
    update sign_in_link set used_at = now() where id = p_id;
    return query select r.email, r.purpose, 'ok'::text;
  end $$;

CREATE FUNCTION public.auth_link_create(p_id uuid, p_hash text, p_email text, p_purpose text, p_expires timestamp with time zone) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  declare n integer;
  begin
    -- abuse cap: 5 links per address per hour (the API answers the same either way)
    select count(*) into n from sign_in_link where email = p_email and created_at > now() - interval '1 hour';
    if n >= 5 then return n; end if;
    insert into sign_in_link (id, secret_hash, email, purpose, expires_at) values (p_id, p_hash, p_email, p_purpose, p_expires);
    return n;
  end $$;

CREATE FUNCTION public.auth_link_peek(p_id uuid, p_hash text) RETURNS TABLE(email text, purpose text, outcome text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ select l.email, l.purpose, case when l.used_at is not null then 'used' when l.expires_at <= now() then 'expired' else 'ok' end
        from sign_in_link l where l.id = p_id and l.secret_hash = p_hash $$;

CREATE FUNCTION public.auth_memberships(p_issuer text, p_subject text) RETURNS TABLE(tenant_id uuid, user_id uuid, role text, event_scopes uuid[])
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
    select m.tenant_id, m.user_id, m.role, m.event_scopes
    from app_user u join membership m on m.user_id = u.id
    join tenant t on t.id = m.tenant_id and t.deleted_at is null
    where u.issuer = p_issuer and u.subject = p_subject
  $$;

CREATE FUNCTION public.auth_memberships_v2(p_issuer text, p_subject text) RETURNS TABLE(tenant_id uuid, user_id uuid, role text, event_scopes uuid[], access_until timestamp with time zone, ending text, pending boolean)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
    select m.tenant_id, m.user_id, m.role, m.event_scopes, m.access_until,
           case when m.access_until is not null and m.access_until <= now() then 'expired' end, m.pending_since is not null
    from app_user u join membership m on m.user_id = u.id
    join tenant t on t.id = m.tenant_id and t.deleted_at is null
    where u.issuer = p_issuer and u.subject = p_subject
      and (m.access_until is null or m.access_until > now() - interval '7 days')
    union all
    select o.tenant_id, o.user_id, o.role, o.event_scopes, o.grace_until, 'removed', false
    from app_user u join member_offboarding o on o.user_id = u.id
    join tenant t on t.id = o.tenant_id and t.deleted_at is null
    where u.issuer = p_issuer and u.subject = p_subject and o.grace_until > now()
      and not exists (select 1 from membership m where m.tenant_id = o.tenant_id and m.user_id = o.user_id)
  $$;

CREATE FUNCTION public.auth_mfa_accept(p_issuer text, p_subject text, p_step bigint) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  begin
    update user_mfa set last_step = p_step, confirmed_at = coalesce(confirmed_at, now()), failed_count = 0, locked_until = null
      where issuer = p_issuer and subject = p_subject and (last_step is null or last_step < p_step)
        and (locked_until is null or locked_until <= now());
    return found;
  end $$;

CREATE FUNCTION public.auth_mfa_enrol(p_issuer text, p_subject text, p_sealed text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  begin
    insert into user_mfa (issuer, subject, totp_sealed) values (p_issuer, p_subject, p_sealed)
      on conflict (issuer, subject) do update set totp_sealed = excluded.totp_sealed, created_at = now(), last_step = null
      where user_mfa.confirmed_at is null;
    return found;
  end $$;

CREATE FUNCTION public.auth_mfa_fail(p_issuer text, p_subject text) RETURNS timestamp with time zone
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  declare r user_mfa;
  begin
    update user_mfa set failed_count = failed_count + 1 where issuer = p_issuer and subject = p_subject returning * into r;
    if not found then return null; end if;
    if r.failed_count >= 5 and r.failed_count % 5 = 0 then
      update user_mfa set locked_until = now() + least(interval '24 hours', interval '15 minutes' * power(2, r.failed_count / 5 - 1))
        where issuer = p_issuer and subject = p_subject returning locked_until into r.locked_until;
    end if;
    return r.locked_until;
  end $$;

CREATE FUNCTION public.auth_mfa_get(p_issuer text, p_subject text) RETURNS TABLE(totp_sealed text, confirmed_at timestamp with time zone, last_step bigint, failed_count integer, locked_until timestamp with time zone, recovery_left integer)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ select totp_sealed, confirmed_at, last_step, failed_count, locked_until, cardinality(recovery_hashes) from user_mfa where issuer = p_issuer and subject = p_subject $$;

CREATE FUNCTION public.auth_mfa_reset(p_issuer text, p_subject text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ begin delete from user_mfa where issuer = p_issuer and subject = p_subject; return found; end $$;

CREATE FUNCTION public.auth_mfa_set_recovery(p_issuer text, p_subject text, p_hashes text[]) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ begin update user_mfa set recovery_hashes = p_hashes where issuer = p_issuer and subject = p_subject and confirmed_at is null; return found; end $$;

CREATE FUNCTION public.auth_mfa_use_recovery(p_issuer text, p_subject text, p_hash text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ begin
    update user_mfa set recovery_hashes = array_remove(recovery_hashes, p_hash), failed_count = 0, locked_until = null
      where issuer = p_issuer and subject = p_subject and confirmed_at is not null and p_hash = any(recovery_hashes)
        and (locked_until is null or locked_until <= now());
    return found;
  end $$;

CREATE FUNCTION public.auth_offboarded(p_tenant uuid, p_issuer text, p_subject text) RETURNS TABLE(user_id uuid, role text, event_scopes uuid[])
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ select o.user_id, o.role, o.event_scopes from app_user u join member_offboarding o on o.user_id = u.id
        where o.tenant_id = p_tenant and u.issuer = p_issuer and u.subject = p_subject
          and not exists (select 1 from membership m where m.tenant_id = o.tenant_id and m.user_id = o.user_id) $$;

CREATE FUNCTION public.auth_session_bind(p_id uuid, p_hash text, p_tenant uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ begin update auth_session set bound_tenant = p_tenant where id = p_id and secret_hash = p_hash and revoked_at is null; return found; end $$;

CREATE FUNCTION public.auth_session_check(p_id uuid, p_hash text) RETURNS TABLE(issuer text, subject text, email text, kind text, device_id text, mfa boolean, expires_at timestamp with time zone, revoked_at timestamp with time zone, revoke_reason text, display_name text, tenant_id uuid, upload_only boolean)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
    select s.issuer, s.subject, s.email, s.kind, s.device_id, s.mfa, s.expires_at, s.revoked_at, s.revoke_reason, u.display_name, s.bound_tenant, s.upload_only
    from auth_session s left join app_user u on u.issuer = s.issuer and u.subject = s.subject
    where s.id = p_id and s.secret_hash = p_hash
  $$;

CREATE FUNCTION public.auth_session_devices(p_issuer text, p_subject text) RETURNS TABLE(device_id text, created_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ select s.device_id, max(s.created_at) from auth_session s
        where s.issuer = p_issuer and s.subject = p_subject and s.device_id is not null and s.kind = 'device'
        group by s.device_id $$;

CREATE FUNCTION public.auth_session_keep_upload(p_id uuid, p_hash text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ begin
    update auth_session set upload_only = true, expires_at = least(expires_at, now() + interval '7 days')
      where id = p_id and secret_hash = p_hash and revoked_at is null;
    return found;
  end $$;

CREATE FUNCTION public.auth_session_open(p_id uuid, p_hash text, p_issuer text, p_subject text, p_email text, p_kind text, p_device text, p_mfa boolean, p_via text, p_expires timestamp with time zone) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ insert into auth_session (id, secret_hash, issuer, subject, email, kind, device_id, mfa, via, expires_at)
        values (p_id, p_hash, p_issuer, p_subject, p_email, p_kind, p_device, p_mfa, p_via, p_expires) $$;

CREATE FUNCTION public.auth_session_touch(p_id uuid) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ update auth_session set last_used_at = now() where id = p_id and (last_used_at is null or last_used_at < now() - interval '1 minute') $$;

CREATE FUNCTION public.auth_session_update(p_id uuid, p_hash text, p_expires timestamp with time zone, p_mfa boolean, p_revoke text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  begin
    update auth_session set
      expires_at = coalesce(p_expires, expires_at),
      mfa = mfa or coalesce(p_mfa, false),
      revoked_at = case when p_revoke is not null then coalesce(revoked_at, now()) else revoked_at end,
      revoke_reason = coalesce(revoke_reason, p_revoke)
    where id = p_id and secret_hash = p_hash and revoked_at is null;
    return found;
  end $$;

CREATE FUNCTION public.auth_touch_api_key(p_id uuid) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ update api_key set last_used_at = now() where id = p_id and (last_used_at is null or last_used_at < now() - interval '1 minute') $$;

CREATE FUNCTION public.ensure_user(p_issuer text, p_subject text, p_email text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  declare v uuid;
  begin
    insert into app_user (issuer, subject, email) values (p_issuer, p_subject, p_email)
      on conflict (issuer, subject) do update set email = coalesce(excluded.email, app_user.email)
      returning id into v;
    return v;
  end $$;

CREATE FUNCTION public.ensure_user_named(p_issuer text, p_subject text, p_email text, p_name text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  declare v uuid;
  begin
    insert into app_user (issuer, subject, email, display_name) values (p_issuer, p_subject, p_email, p_name)
      on conflict (issuer, subject) do update set email = coalesce(excluded.email, app_user.email), display_name = coalesce(excluded.display_name, app_user.display_name)
      returning id into v;
    return v;
  end $$;

CREATE FUNCTION public.lc_rating_index(cfg jsonb, r text) RETURNS integer
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  select case
    when r is null or cfg is null or jsonb_typeof(cfg -> 'levels') is distinct from 'array' or (cfg ->> 'enabled') = 'false' then null
    else coalesce(
      (select (o.i - 1)::int from jsonb_array_elements(cfg -> 'levels') with ordinality as o(v, i) where o.v ->> 'key' = r order by o.i limit 1),
      case when r in ('A', 'B', 'C') and jsonb_array_length(cfg -> 'levels') > 0 then least(ascii(r) - 65, jsonb_array_length(cfg -> 'levels') - 1) end)
  end
$$;

CREATE FUNCTION public.lc_rating_level(cfg jsonb, r text) RETURNS jsonb
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  select cfg -> 'levels' -> public.lc_rating_index(cfg, r)
$$;

CREATE FUNCTION public.lead_email_consent(p_tenant uuid, p_lead uuid) RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
  select case
    when exists (select 1 from consent_record r where r.tenant_id = p_tenant and r.lead_id = p_lead and r.purpose = 'marketing_email' and r.withdrawn_at is null and r.doi_status <> 'declined') then 'yes'
    else coalesce(
      (select case h.change when 'shown_no_answer' then 'no_answer' when 'given' then 'yes' else 'no' end
         from consent_history h
        where h.tenant_id = p_tenant and h.lead_id = p_lead and h.purpose = 'marketing_email'
          and h.change in ('given', 'withdrawn', 'refused', 'shown_no_answer', 'doi_declined')
        order by h.recorded_at desc, h.id desc limit 1),
      (select case when l.consent ->> 'marketingEmail' = 'false' then 'no' else 'not_asked' end
         from lead l where l.tenant_id = p_tenant and l.id = p_lead),
      'not_asked')
  end
$$;

CREATE FUNCTION public.lead_marketing_permission(p_tenant uuid, p_lead uuid) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
  select coalesce((
    select cr.withdrawn_at is null and cr.doi_status = 'confirmed' and cr.doi_recipient_hash is not null
       and not exists (select 1 from suppression s where s.tenant_id = cr.tenant_id and s.subject_hash = cr.doi_recipient_hash)
    from consent_record cr where cr.tenant_id = p_tenant and cr.lead_id = p_lead and cr.purpose = 'marketing_email'), false)
$$;

CREATE FUNCTION public.maintenance_tenants() RETURNS SETOF uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  select id from tenant order by id
$$;

CREATE FUNCTION public.push_dead_sessions(p_ids uuid[]) RETURNS TABLE(session_id uuid)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  select x.id from unnest(p_ids) as x(id)
  where not exists (select 1 from auth_session s where s.id = x.id and s.revoked_at is null and not s.upload_only and s.expires_at > now())
$$;

CREATE FUNCTION public.sched_tenant_ids() RETURNS TABLE(tenant_id uuid)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ select t.id from tenant t where t.deleted_at is null order by t.id $$;

CREATE FUNCTION public.webhook_emit(p_type text, p_aggregate_id text, p_event_id uuid, p_data jsonb) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $_$
declare
  v_tenant  uuid := app_tenant();
  v_ns      text := coalesce(nullif(current_setting('app.job_ns', true), ''), 'lf');
  v_event   uuid;
  v_outbox  bigint;
  v_delivery uuid;
  v_subs    uuid[];
  s record;
begin
  if v_tenant is null then raise exception 'webhook_emit needs a tenant context'; end if;
  if v_ns !~ '^[a-z0-9]{1,32}$' then v_ns := 'lf'; end if;
  select array_agg(w.id order by w.id) into v_subs from webhook_subscription w
   where w.tenant_id = v_tenant and w.status = 'active' and w.deleted_at is null
     and p_type = any(w.event_types) and (w.event_ids is null or p_event_id = any(w.event_ids))
     and _lc_webhook_creator_ok(v_tenant, w.created_by, p_type);
  if v_subs is null then
    return null;  -- nobody (allowed) listens: no outbox row, no work
  end if;
  v_event := gen_random_uuid();
  insert into outbox_event (tenant_id, type, aggregate_id, payload, event_id, dispatched_at)
    values (v_tenant, p_type, p_aggregate_id, p_data, v_event, now()) returning id into v_outbox;
  for s in select w.id, w.ordering from webhook_subscription w where w.tenant_id = v_tenant and w.id = any(v_subs) order by w.id loop
    insert into webhook_delivery (tenant_id, subscription_id, outbox_id, event_id, event_type, next_attempt_at)
      values (v_tenant, s.id, v_outbox, v_event, p_type, now()) returning id into v_delivery;
    if s.ordering = 'per_subscription' then
      perform graphile_worker.lc_add_job(v_ns || '.webhook.drain', json_build_object('tenantId', v_tenant, 'subscriptionId', s.id),
        v_ns || '.whq.' || s.id, null, 25, v_ns || '.whq.' || s.id);
    else
      perform graphile_worker.lc_add_job(v_ns || '.webhook.deliver', json_build_object('tenantId', v_tenant, 'deliveryId', v_delivery),
        null, null, 25, v_ns || '.whd.' || v_delivery);
    end if;
  end loop;
  return v_event;
end $_$;

CREATE FUNCTION sync._lc_badge_source_v() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
declare
  t uuid := case when tg_op = 'DELETE' then old.tenant_id else new.tenant_id end;
  ev uuid := case when tg_op = 'DELETE' then old.event_id else new.event_id end;
begin
  update sync.event_v v set camera_default = (select b.camera_default from public.badge_source b where b.tenant_id = t and b.event_id = ev)
    where v.tenant_id = t and v.id = ev
      and v.camera_default is distinct from (select b.camera_default from public.badge_source b where b.tenant_id = t and b.event_id = ev);
  return null;
end $$;

CREATE FUNCTION sync._lc_branding_v() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
declare
  t uuid;
  ev uuid;
begin
  if tg_table_name = 'tenant' then
    t := new.id;
  else
    t := case when tg_op = 'DELETE' then old.tenant_id else new.tenant_id end;
  end if;
  if tg_table_name = 'brand_logo' then
    ev := case when tg_op = 'DELETE' then old.event_id else new.event_id end;
  end if;
  update sync.event_v v set branding = sync.branding_of(t, v.id)
    where v.tenant_id = t and (ev is null or v.id = ev)
      and v.branding is distinct from sync.branding_of(t, v.id);
  return null;
end $$;

CREATE FUNCTION sync._lc_consent_v() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
begin
  if tg_op <> 'INSERT' then
    delete from sync.consent_text_v where tenant_id = old.tenant_id and id = old.id
      and (tg_op = 'DELETE' or old.tenant_id is distinct from new.tenant_id or old.id is distinct from new.id);
  end if;
  if tg_op = 'DELETE' then
    return null;
  end if;
  perform sync._lc_put_consent_v(sync.consent_text_v_of(new));
  return null;
end $$;

CREATE FUNCTION sync._lc_event_v() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
begin
  if tg_op <> 'INSERT' then
    if tg_op = 'DELETE' or old.tenant_id is distinct from new.tenant_id or old.id is distinct from new.id or new.deleted_at is not null then
      delete from sync.event_v where tenant_id = old.tenant_id and id = old.id;
    end if;
  end if;
  if tg_op = 'DELETE' or new.deleted_at is not null then
    return null;
  end if;
  insert into sync.event_v as v select * from sync.event_v_of(new)
  on conflict (tenant_id, id) do update set
    (slug, name, starts_on, ends_on, questionnaire, questionnaire_version_id, camera_default, rating, branding) =
    (excluded.slug, excluded.name, excluded.starts_on, excluded.ends_on, excluded.questionnaire, excluded.questionnaire_version_id, excluded.camera_default, excluded.rating, excluded.branding)
  where v is distinct from excluded;
  return null;
end $$;

CREATE FUNCTION sync._lc_help_v() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
begin
  if tg_op = 'DELETE' then
    delete from sync.help_request_v where tenant_id = old.tenant_id and id = old.id;
    return null;
  end if;
  perform sync._lc_put_help_v(sync.help_request_v_of(new));
  return null;
end $$;

CREATE FUNCTION sync._lc_lead_v() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
begin
  perform sync._lc_team_v(tg_op, old, new);
  if tg_op <> 'INSERT' then
    if tg_op = 'DELETE' or old.tenant_id is distinct from new.tenant_id or old.id is distinct from new.id or new.deleted_at is not null then
      delete from sync.lead_v where tenant_id = old.tenant_id and id = old.id;
    end if;
  end if;
  if tg_op = 'DELETE' or new.deleted_at is not null then
    return null;
  end if;
  perform sync._lc_put_lead_v(sync.lead_v_of(new));
  return null;
end $$;

CREATE FUNCTION sync._lc_note_v() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
declare
  ev uuid;
  principal text;
  visible boolean;
  aud text;
  prev text;
begin
  if tg_op <> 'INSERT' then
    if tg_op = 'DELETE' or old.tenant_id is distinct from new.tenant_id or old.id is distinct from new.id
       or old.lead_id is distinct from new.lead_id or new.deleted_at is not null then
      delete from sync.note_entry_v where tenant_id = old.tenant_id and id = old.id;
    end if;
  end if;
  if tg_op = 'DELETE' or new.deleted_at is not null then
    return null;
  end if;
  prev := current_setting('app.tenant_id', true);
  if prev is distinct from new.tenant_id::text then perform set_config('app.tenant_id', new.tenant_id::text, true); end if;
  select l.event_id, l.captured_by_principal, l.deleted_at is null and l.erased_at is null,
         case when new.visibility = 'team' and l.status <> 'discarded' then 'team' else 'owner' end
    into ev, principal, visible, aud from public.lead l where l.tenant_id = new.tenant_id and l.id = new.lead_id;
  if prev is distinct from new.tenant_id::text then perform set_config('app.tenant_id', coalesce(prev, ''), true); end if;
  if ev is null or not visible then
    if tg_op <> 'INSERT' then delete from sync.note_entry_v where tenant_id = new.tenant_id and id = new.id; end if;
    return null;
  end if;
  -- inline (same values as sync.note_entry_v_of: live = sync.note_live, audience = sync.note_audience)
  insert into sync.note_entry_v as v (tenant_id, id, lead_id, event_id, conversation_principal, audience, author_user_id, author_label, body, created_at, hlc, edited_at, updated_at, mentions)
  values (new.tenant_id, new.id, new.lead_id, ev, principal, aud, new.author_user_id, new.author_label, new.body, new.created_at, new.hlc, new.edited_at, new.updated_at, to_jsonb(new.mentions))
  on conflict (tenant_id, id) do update set
    (lead_id, event_id, conversation_principal, audience, author_user_id, author_label, body, created_at, hlc, edited_at, updated_at, mentions) =
    (excluded.lead_id, excluded.event_id, excluded.conversation_principal, excluded.audience, excluded.author_user_id, excluded.author_label, excluded.body,
     excluded.created_at, excluded.hlc, excluded.edited_at, excluded.updated_at, excluded.mentions)
  where v is distinct from excluded;
  return null;
end $$;

CREATE FUNCTION sync._lc_privacy_url_v() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
begin
  if tg_op = 'UPDATE' and old.privacy_url is not distinct from new.privacy_url then return null; end if;
  perform sync._lc_put_consent_v(sync.consent_text_v_of(c)) from public.consent_notice c
    where c.tenant_id = (case when tg_op = 'DELETE' then old.tenant_id else new.tenant_id end) and c.purpose = 'capture_notice';
  return null;
end $$;

CREATE TABLE sync.consent_text_v (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL,
    purpose text NOT NULL,
    language text NOT NULL,
    version text NOT NULL,
    body text NOT NULL,
    valid_from timestamp with time zone NOT NULL,
    privacy_url text
);

CREATE FUNCTION sync._lc_put_consent_v(r sync.consent_text_v) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  insert into sync.consent_text_v as v select (r).*
  on conflict (tenant_id, id) do update set
    (purpose, language, version, body, valid_from, privacy_url) = (excluded.purpose, excluded.language, excluded.version, excluded.body, excluded.valid_from, excluded.privacy_url)
  where v is distinct from excluded
$$;

CREATE TABLE sync.help_request_v (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL,
    event_id uuid NOT NULL,
    lead_id uuid,
    requester_user_id uuid,
    requester_label text NOT NULL,
    topic text,
    targets jsonb,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    answered_by_user_id uuid,
    answered_by_label text,
    answered_at timestamp with time zone
);

CREATE FUNCTION sync._lc_put_help_v(r sync.help_request_v) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  insert into sync.help_request_v as v select (r).*
  on conflict (tenant_id, id) do update set
    (event_id, lead_id, requester_user_id, requester_label, topic, targets, created_at, expires_at, answered_by_user_id, answered_by_label, answered_at) =
    (excluded.event_id, excluded.lead_id, excluded.requester_user_id, excluded.requester_label, excluded.topic, excluded.targets, excluded.created_at,
     excluded.expires_at, excluded.answered_by_user_id, excluded.answered_by_label, excluded.answered_at)
  where v is distinct from excluded
$$;

CREATE TABLE sync.lead_v (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL,
    event_id uuid NOT NULL,
    captured_by_principal text NOT NULL,
    status text NOT NULL,
    source text NOT NULL,
    captured_by text NOT NULL,
    captured_at timestamp with time zone NOT NULL,
    completed_at timestamp with time zone,
    consent jsonb,
    notes text,
    raw_qr text,
    answers jsonb NOT NULL,
    first_name text,
    last_name text,
    email text,
    company text,
    job_title text,
    phone text,
    mobile text,
    website text,
    street text,
    city text,
    zip text,
    country text,
    score integer,
    score_version text,
    crm_status text,
    crm_reason text,
    conflicts integer NOT NULL,
    field_hlc jsonb NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    person_id uuid,
    rating text,
    contact_type text,
    intention text,
    owner_user_id uuid,
    owner_label text,
    visitor_language text
);

CREATE FUNCTION sync._lc_put_lead_v(r sync.lead_v) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  insert into sync.lead_v as v select (r).*
  on conflict (tenant_id, id) do update set
    (event_id, captured_by_principal, status, source, captured_by, captured_at, completed_at, consent, notes, raw_qr, answers,
     first_name, last_name, email, company, job_title, phone, mobile, website, street, city, zip, country,
     score, score_version, crm_status, crm_reason, conflicts, field_hlc, updated_at,
     person_id, rating, contact_type, intention, owner_user_id, owner_label, visitor_language) =
    (excluded.event_id, excluded.captured_by_principal, excluded.status, excluded.source, excluded.captured_by, excluded.captured_at,
     excluded.completed_at, excluded.consent, excluded.notes, excluded.raw_qr, excluded.answers,
     excluded.first_name, excluded.last_name, excluded.email, excluded.company, excluded.job_title, excluded.phone, excluded.mobile,
     excluded.website, excluded.street, excluded.city, excluded.zip, excluded.country,
     excluded.score, excluded.score_version, excluded.crm_status, excluded.crm_reason, excluded.conflicts, excluded.field_hlc, excluded.updated_at,
     excluded.person_id, excluded.rating, excluded.contact_type, excluded.intention, excluded.owner_user_id, excluded.owner_label, excluded.visitor_language)
  where v is distinct from excluded
$$;

CREATE TABLE sync.note_entry_v (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL,
    lead_id uuid NOT NULL,
    event_id uuid NOT NULL,
    conversation_principal text NOT NULL,
    audience text NOT NULL,
    author_user_id uuid,
    author_label text NOT NULL,
    body text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    hlc text NOT NULL,
    edited_at timestamp with time zone,
    updated_at timestamp with time zone NOT NULL,
    mentions jsonb DEFAULT '[]'::jsonb NOT NULL
);

CREATE FUNCTION sync._lc_put_note_v(r sync.note_entry_v) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  insert into sync.note_entry_v as v select (r).*
  on conflict (tenant_id, id) do update set
    (lead_id, event_id, conversation_principal, audience, author_user_id, author_label, body, created_at, hlc, edited_at, updated_at, mentions) =
    (excluded.lead_id, excluded.event_id, excluded.conversation_principal, excluded.audience, excluded.author_user_id, excluded.author_label, excluded.body,
     excluded.created_at, excluded.hlc, excluded.edited_at, excluded.updated_at, excluded.mentions)
  where v is distinct from excluded
$$;

CREATE TABLE sync.team_conversation_v (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL,
    event_id uuid NOT NULL,
    person_id uuid,
    person_name text,
    company text,
    owner_user_id uuid,
    owner_label text,
    intention text,
    captured_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    handed_by_user_id uuid,
    handed_by_label text,
    handed_at timestamp with time zone,
    handover_note_id uuid
);

CREATE FUNCTION sync._lc_put_team_v(r sync.team_conversation_v) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  insert into sync.team_conversation_v as v select (r).*
  on conflict (tenant_id, id) do update set
    (event_id, person_id, person_name, company, owner_user_id, owner_label, intention, captured_at, updated_at,
     handed_by_user_id, handed_by_label, handed_at, handover_note_id) =
    (excluded.event_id, excluded.person_id, excluded.person_name, excluded.company, excluded.owner_user_id, excluded.owner_label, excluded.intention, excluded.captured_at, excluded.updated_at,
     excluded.handed_by_user_id, excluded.handed_by_label, excluded.handed_at, excluded.handover_note_id)
  where v is distinct from excluded
$$;

CREATE FUNCTION sync._lc_team_v(p_op text, p_old public.lead, p_new public.lead) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
declare
  n public.note_entry;
  prev text;
begin
  if p_op <> 'INSERT' then
    if p_op = 'DELETE' or p_old.tenant_id is distinct from p_new.tenant_id or p_old.id is distinct from p_new.id or not sync.team_visible(p_new) then
      delete from sync.team_conversation_v where tenant_id = p_old.tenant_id and id = p_old.id;
    end if;
    if p_op = 'DELETE' or p_old.tenant_id is distinct from p_new.tenant_id or p_old.id is distinct from p_new.id or not sync.note_live(p_new) then
      delete from sync.note_entry_v where tenant_id = p_old.tenant_id and lead_id = p_old.id;
    end if;
  end if;
  if p_op = 'DELETE' or not sync.note_live(p_new) then
    return;
  end if;
  if p_op <> 'INSERT' and (p_old.event_id is distinct from p_new.event_id or p_old.captured_by_principal is distinct from p_new.captured_by_principal
      or p_old.tenant_id is distinct from p_new.tenant_id or sync.team_visible(p_old) is distinct from sync.team_visible(p_new) or not sync.note_live(p_old)) then
    -- FORCE RLS binds this definer too: read the row's tenant (an admin write has no tenant set), then restore
    prev := current_setting('app.tenant_id', true);
    if prev is distinct from p_new.tenant_id::text then perform set_config('app.tenant_id', p_new.tenant_id::text, true); end if;
    for n in select * from public.note_entry e where e.tenant_id = p_new.tenant_id and e.lead_id = p_new.id and e.deleted_at is null loop
      perform sync._lc_put_note_v(sync.note_entry_v_of(n, p_new));
    end loop;
    if prev is distinct from p_new.tenant_id::text then perform set_config('app.tenant_id', coalesce(prev, ''), true); end if;
  end if;
  if not sync.team_visible(p_new) then
    return;
  end if;
  -- inline (hot path: every lead write); same values as sync.team_conversation_v_of, checked by tests/sync/sync-contract
  insert into sync.team_conversation_v as v (tenant_id, id, event_id, person_id, person_name, company, owner_user_id, owner_label, intention, captured_at, updated_at,
                                             handed_by_user_id, handed_by_label, handed_at, handover_note_id)
  values (p_new.tenant_id, p_new.id, p_new.event_id, p_new.person_id,
          nullif(btrim(coalesce(p_new.contact ->> 'firstName', '') || ' ' || coalesce(p_new.contact ->> 'lastName', '')), ''),
          p_new.contact ->> 'company', p_new.owner_user_id, p_new.owner_label, p_new.intention, p_new.captured_at, p_new.updated_at,
          p_new.handed_by_user_id, p_new.handed_by_label, p_new.handed_at, p_new.handover_note_id)
  on conflict (tenant_id, id) do update set
    (event_id, person_id, person_name, company, owner_user_id, owner_label, intention, captured_at, updated_at,
     handed_by_user_id, handed_by_label, handed_at, handover_note_id) =
    (excluded.event_id, excluded.person_id, excluded.person_name, excluded.company, excluded.owner_user_id, excluded.owner_label, excluded.intention, excluded.captured_at, excluded.updated_at,
     excluded.handed_by_user_id, excluded.handed_by_label, excluded.handed_at, excluded.handover_note_id)
  where v is distinct from excluded;
  return;
end $$;

CREATE FUNCTION sync._lc_truncate_v() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
begin
  if tg_table_name = 'lead' then
    truncate sync.lead_v, sync.team_conversation_v, sync.note_entry_v;
  elsif tg_table_name = 'note_entry' then
    truncate sync.note_entry_v;
  elsif tg_table_name = 'consent_notice' then
    truncate sync.consent_text_v;
  else
    truncate sync.event_v;
  end if;
  return null;
end $$;

CREATE FUNCTION sync.branding_of(p_tenant uuid, p_event uuid) RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  with l as (
    select b.light_png, b.dark_png from public.brand_logo b
     where b.tenant_id = p_tenant and (b.event_id = p_event or b.event_id is null)
     order by b.event_id is null limit 1
  ), s as (select accent from public.brand_setting where tenant_id = p_tenant)
  select case when exists (select 1 from l) or exists (select 1 from s where accent is not null) then
    jsonb_build_object(
      'name', (select t.name from public.tenant t where t.id = p_tenant),
      'light', (select light_png from l),
      'dark', (select dark_png from l),
      'accent', (select accent from s)
    )::text end
$$;

CREATE TABLE public.consent_notice (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    purpose text NOT NULL,
    language text NOT NULL,
    version text NOT NULL,
    body text NOT NULL,
    valid_from timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT consent_notice_body_check CHECK (((length(body) >= 1) AND (length(body) <= 20000))),
    CONSTRAINT consent_notice_language_check CHECK ((language = ANY (ARRAY['de'::text, 'en'::text]))),
    CONSTRAINT consent_notice_purpose_check CHECK ((purpose = ANY (ARRAY['marketing_email'::text, 'capture_notice'::text, 'partner_sharing'::text, 'marketing_question'::text]))),
    CONSTRAINT consent_notice_version_check CHECK ((version ~ '^[A-Za-z0-9._-]{1,32}$'::text))
);

ALTER TABLE ONLY public.consent_notice FORCE ROW LEVEL SECURITY;

CREATE FUNCTION sync.consent_text_v_of(c public.consent_notice) RETURNS sync.consent_text_v
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  select row(c.tenant_id, c.id, c.purpose, c.language, c.version, c.body, c.valid_from,
             case when c.purpose = 'capture_notice' then (select m.privacy_url from public.mail_policy m where m.tenant_id = c.tenant_id) end)::sync.consent_text_v
$$;

CREATE TABLE public.event (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    starts_on date,
    ends_on date,
    questionnaire_version_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    questionnaire_def jsonb,
    venue text,
    booth text,
    languages text[] DEFAULT '{en}'::text[] NOT NULL,
    time_zone text DEFAULT 'Europe/Berlin'::text NOT NULL,
    capturer_owns_unmatched boolean DEFAULT false NOT NULL,
    rating jsonb DEFAULT '{"scale": "hot_warm_cold", "levels": [{"key": "hot", "tone": "strong", "label_de": "Heiß", "label_en": "Hot", "crm_value": "Hot"}, {"key": "warm", "tone": "normal", "label_de": "Warm", "label_en": "Warm", "crm_value": "Warm"}, {"key": "cold", "tone": "quiet", "label_de": "Kalt", "label_en": "Cold", "crm_value": "Cold"}], "enabled": true}'::jsonb NOT NULL,
    materials jsonb DEFAULT '[]'::jsonb NOT NULL,
    CONSTRAINT event_booth_check CHECK (((booth IS NULL) OR (length(booth) <= 100))),
    CONSTRAINT event_materials_check CHECK (((jsonb_typeof(materials) = 'array'::text) AND (jsonb_array_length(materials) <= 30))),
    CONSTRAINT event_rating_check CHECK (((jsonb_typeof(rating) = 'object'::text) AND (jsonb_typeof((rating -> 'enabled'::text)) = 'boolean'::text) AND ((rating ->> 'scale'::text) = ANY (ARRAY['hot_warm_cold'::text, 'abc'::text, 'custom'::text])) AND (jsonb_typeof((rating -> 'levels'::text)) = 'array'::text) AND ((jsonb_array_length((rating -> 'levels'::text)) >= 2) AND (jsonb_array_length((rating -> 'levels'::text)) <= 5)))),
    CONSTRAINT event_slug_check CHECK ((slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'::text)),
    CONSTRAINT event_time_zone_check CHECK (((length(time_zone) >= 1) AND (length(time_zone) <= 64))),
    CONSTRAINT event_venue_check CHECK (((venue IS NULL) OR (length(venue) <= 200)))
);

ALTER TABLE ONLY public.event FORCE ROW LEVEL SECURITY;

COMMENT ON COLUMN public.event.capturer_owns_unmatched IS 'routing fallback: when no rule matches, the capturing member owns the conversation (US-344)';

COMMENT ON COLUMN public.event.rating IS 'the manual rating of this event (on/off, scale, levels best -> worst with labels and CRM value)';

COMMENT ON COLUMN public.event.materials IS 'material names a reply-mode follow-up draft may name when requested (by name only)';

CREATE TABLE sync.event_v (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    starts_on date,
    ends_on date,
    questionnaire jsonb,
    questionnaire_version_id uuid NOT NULL,
    camera_default text,
    rating jsonb,
    branding text
);

CREATE FUNCTION sync.event_v_of(e public.event) RETURNS sync.event_v
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  select row(e.tenant_id, e.id, e.slug, e.name, e.starts_on, e.ends_on, e.questionnaire_def, e.questionnaire_version_id,
             (select b.camera_default from public.badge_source b where b.tenant_id = e.tenant_id and b.event_id = e.id),
             e.rating, sync.branding_of(e.tenant_id, e.id))::sync.event_v
$$;

CREATE TABLE public.help_request (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL,
    event_id uuid NOT NULL,
    lead_id uuid,
    requester_principal text NOT NULL,
    requester_user_id uuid,
    requester_label text NOT NULL,
    topic text,
    targets uuid[],
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    answered_by_user_id uuid,
    answered_by_label text,
    answered_at timestamp with time zone,
    CONSTRAINT help_request_answered_by_label_check CHECK ((length(answered_by_label) <= 200)),
    CONSTRAINT help_request_requester_label_check CHECK ((length(requester_label) <= 200)),
    CONSTRAINT help_request_targets_check CHECK (((targets IS NULL) OR ((cardinality(targets) >= 1) AND (cardinality(targets) <= 50)))),
    CONSTRAINT help_request_topic_check CHECK ((length(topic) <= 200))
);

ALTER TABLE ONLY public.help_request FORCE ROW LEVEL SECURITY;

CREATE FUNCTION sync.help_request_v_of(r public.help_request) RETURNS sync.help_request_v
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  select row(r.tenant_id, r.id, r.event_id, r.lead_id, r.requester_user_id, r.requester_label, r.topic, to_jsonb(r.targets),
             r.created_at, r.expires_at, r.answered_by_user_id, r.answered_by_label, r.answered_at)::sync.help_request_v
$$;

CREATE FUNCTION sync.lead_v_of(l public.lead) RETURNS sync.lead_v
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  select row(l.tenant_id, l.id, l.event_id, l.captured_by_principal, l.status, l.source, l.captured_by, l.captured_at,
             l.completed_at, l.consent, l.notes, l.raw_qr, l.answers,
             l.contact ->> 'firstName', l.contact ->> 'lastName', l.contact ->> 'email', l.contact ->> 'company',
             l.contact ->> 'jobTitle', l.contact ->> 'phone', l.contact ->> 'mobile', l.contact ->> 'website',
             l.contact ->> 'street', l.contact ->> 'city', l.contact ->> 'zip', l.contact ->> 'country',
             l.score, l.score_version, l.crm_status, l.crm_reason, l.conflicts, l.field_hlc, l.updated_at,
             l.person_id, l.rating, l.contact_type, l.intention, l.owner_user_id, l.owner_label, l.visitor_language)::sync.lead_v
$$;

CREATE TABLE public.note_entry (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL,
    lead_id uuid NOT NULL,
    author_principal text NOT NULL,
    author_user_id uuid,
    author_label text NOT NULL,
    body text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    hlc text NOT NULL,
    field_hlc jsonb DEFAULT '{}'::jsonb NOT NULL,
    edited_at timestamp with time zone,
    deleted_at timestamp with time zone,
    origin text DEFAULT 'device'::text NOT NULL,
    visibility text DEFAULT 'team'::text NOT NULL,
    crm_remote_ids jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    mentions uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    CONSTRAINT note_entry_author_label_check CHECK (((length(author_label) >= 1) AND (length(author_label) <= 200))),
    CONSTRAINT note_entry_body_check CHECK ((length(body) <= 5000)),
    CONSTRAINT note_entry_hlc_check CHECK ((hlc ~ '^\d{15}\.\d{6}\.[A-Za-z0-9_-]{1,64}$'::text)),
    CONSTRAINT note_entry_mentions_check CHECK ((cardinality(mentions) <= 20)),
    CONSTRAINT note_entry_origin_check CHECK ((origin = ANY (ARRAY['device'::text, 'legacy'::text]))),
    CONSTRAINT note_entry_visibility_check CHECK ((visibility = ANY (ARRAY['team'::text, 'owner'::text])))
);

ALTER TABLE ONLY public.note_entry FORCE ROW LEVEL SECURITY;

CREATE FUNCTION sync.note_audience(n public.note_entry, l public.lead) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  select case when n.visibility = 'team' and sync.team_visible(l) then 'team' else 'owner' end
$$;

CREATE FUNCTION sync.note_entry_v_of(n public.note_entry, l public.lead) RETURNS sync.note_entry_v
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  select row(n.tenant_id, n.id, n.lead_id, l.event_id, l.captured_by_principal, sync.note_audience(n, l), n.author_user_id, n.author_label, n.body,
             n.created_at, n.hlc, n.edited_at, n.updated_at, to_jsonb(n.mentions))::sync.note_entry_v
$$;

CREATE FUNCTION sync.note_live(l public.lead) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  select l.deleted_at is null and l.erased_at is null
$$;

CREATE FUNCTION sync.rebuild() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
begin
  alter table public.lead no force row level security;
  alter table public.event no force row level security;
  alter table public.note_entry no force row level security;
  alter table public.consent_notice no force row level security;
  alter table public.mail_policy no force row level security;
  alter table public.badge_source no force row level security;
  alter table public.brand_logo no force row level security;
  alter table public.brand_setting no force row level security;
  alter table public.tenant no force row level security;
  alter table public.help_request no force row level security;
  delete from sync.lead_v v where not exists (select 1 from public.lead l where l.tenant_id = v.tenant_id and l.id = v.id and l.deleted_at is null);
  delete from sync.event_v v where not exists (select 1 from public.event e where e.tenant_id = v.tenant_id and e.id = v.id and e.deleted_at is null);
  delete from sync.team_conversation_v v where not exists (select 1 from public.lead l where l.tenant_id = v.tenant_id and l.id = v.id and sync.team_visible(l));
  delete from sync.note_entry_v v where not exists (
    select 1 from public.note_entry n join public.lead l on l.tenant_id = n.tenant_id and l.id = n.lead_id
    where n.tenant_id = v.tenant_id and n.id = v.id and n.deleted_at is null and sync.note_live(l));
  delete from sync.help_request_v v where not exists (select 1 from public.help_request r where r.tenant_id = v.tenant_id and r.id = v.id);
  delete from sync.consent_text_v v where not exists (select 1 from public.consent_notice c where c.tenant_id = v.tenant_id and c.id = v.id);
  insert into sync.event_v as v select p.* from public.event e, sync.event_v_of(e) p where e.deleted_at is null
    on conflict (tenant_id, id) do update set
      (slug, name, starts_on, ends_on, questionnaire, questionnaire_version_id, camera_default, rating, branding) =
      (excluded.slug, excluded.name, excluded.starts_on, excluded.ends_on, excluded.questionnaire, excluded.questionnaire_version_id, excluded.camera_default, excluded.rating, excluded.branding)
    where v is distinct from excluded;
  perform sync._lc_put_lead_v(sync.lead_v_of(l)) from public.lead l where l.deleted_at is null;
  perform sync._lc_put_team_v(sync.team_conversation_v_of(l)) from public.lead l where sync.team_visible(l);
  perform sync._lc_put_note_v(sync.note_entry_v_of(n, l)) from public.note_entry n join public.lead l on l.tenant_id = n.tenant_id and l.id = n.lead_id
    where n.deleted_at is null and sync.note_live(l);
  perform sync._lc_put_consent_v(sync.consent_text_v_of(c)) from public.consent_notice c;
  perform sync._lc_put_help_v(sync.help_request_v_of(r)) from public.help_request r;
  alter table public.help_request force row level security;
  alter table public.tenant force row level security;
  alter table public.brand_setting force row level security;
  alter table public.brand_logo force row level security;
  alter table public.badge_source force row level security;
  alter table public.mail_policy force row level security;
  alter table public.consent_notice force row level security;
  alter table public.note_entry force row level security;
  alter table public.event force row level security;
  alter table public.lead force row level security;
end $$;

CREATE FUNCTION sync.team_conversation_v_of(l public.lead) RETURNS sync.team_conversation_v
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  select row(l.tenant_id, l.id, l.event_id, l.person_id,
             nullif(btrim(coalesce(l.contact ->> 'firstName', '') || ' ' || coalesce(l.contact ->> 'lastName', '')), ''),
             l.contact ->> 'company', l.owner_user_id, l.owner_label, l.intention, l.captured_at, l.updated_at,
             l.handed_by_user_id, l.handed_by_label, l.handed_at, l.handover_note_id)::sync.team_conversation_v
$$;

CREATE FUNCTION sync.team_visible(l public.lead) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  select l.deleted_at is null and l.erased_at is null and l.status <> 'discarded'
$$;

CREATE TABLE public.account_owner (
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    crm_key text NOT NULL,
    owner_ref text NOT NULL,
    display_name text,
    email text,
    fetched_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT account_owner_crm_key_check CHECK ((length(crm_key) <= 100)),
    CONSTRAINT account_owner_display_name_check CHECK ((length(display_name) <= 200)),
    CONSTRAINT account_owner_email_check CHECK ((length(email) <= 320)),
    CONSTRAINT account_owner_owner_ref_check CHECK ((length(owner_ref) <= 100))
);

ALTER TABLE ONLY public.account_owner FORCE ROW LEVEL SECURITY;

CREATE TABLE public.analytics_setting (
    tenant_id uuid NOT NULL,
    per_person boolean DEFAULT false NOT NULL,
    note text,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT analytics_setting_note_check CHECK ((length(note) <= 500))
);

ALTER TABLE ONLY public.analytics_setting FORCE ROW LEVEL SECURITY;

CREATE TABLE public.api_export (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    format text NOT NULL,
    event_id uuid,
    visible_events uuid[],
    status text DEFAULT 'pending'::text NOT NULL,
    row_count integer,
    lead_ids uuid[],
    content bytea,
    error text,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    ready_at timestamp with time zone,
    expires_at timestamp with time zone,
    CONSTRAINT api_export_format_check CHECK ((format = ANY (ARRAY['csv'::text, 'xlsx'::text, 'vcf'::text]))),
    CONSTRAINT api_export_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'ready'::text, 'failed'::text, 'expired'::text])))
);

ALTER TABLE ONLY public.api_export FORCE ROW LEVEL SECURITY;

CREATE TABLE public.api_idempotency (
    tenant_id uuid NOT NULL,
    principal text NOT NULL,
    operation text NOT NULL,
    idem_key text NOT NULL,
    request_hash text NOT NULL,
    resource_id uuid,
    status_code integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT api_idempotency_idem_key_check CHECK (((length(idem_key) >= 1) AND (length(idem_key) <= 255)))
);

ALTER TABLE ONLY public.api_idempotency FORCE ROW LEVEL SECURITY;

CREATE TABLE public.api_key (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL,
    name text NOT NULL,
    secret_hash text NOT NULL,
    scopes text[] NOT NULL,
    event_scopes uuid[],
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    last_used_at timestamp with time zone,
    CONSTRAINT api_key_check CHECK ((expires_at > created_at))
);

ALTER TABLE ONLY public.api_key FORCE ROW LEVEL SECURITY;

CREATE TABLE public.app_user (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    issuer text NOT NULL,
    subject text NOT NULL,
    email text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    display_name text,
    CONSTRAINT app_user_display_name_check CHECK (((display_name IS NULL) OR ((length(display_name) >= 1) AND (length(display_name) <= 120))))
);

ALTER TABLE ONLY public.app_user FORCE ROW LEVEL SECURITY;

CREATE TABLE public.audit_head (
    tenant_id uuid NOT NULL,
    seq bigint NOT NULL,
    hash text NOT NULL
);

ALTER TABLE ONLY public.audit_head FORCE ROW LEVEL SECURITY;

CREATE TABLE public.audit_log (
    tenant_id uuid NOT NULL,
    seq bigint NOT NULL,
    ts timestamp with time zone NOT NULL,
    actor jsonb NOT NULL,
    action text NOT NULL,
    entity text NOT NULL,
    entity_id text NOT NULL,
    diff jsonb NOT NULL,
    request_id text,
    run_id text,
    prev_hash text NOT NULL,
    hash text NOT NULL
);

ALTER TABLE ONLY public.audit_log FORCE ROW LEVEL SECURITY;

CREATE TABLE public.auth_session (
    id uuid NOT NULL,
    secret_hash text NOT NULL,
    issuer text NOT NULL,
    subject text NOT NULL,
    email text,
    kind text NOT NULL,
    device_id text,
    mfa boolean DEFAULT false NOT NULL,
    via text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    last_used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    revoke_reason text,
    bound_tenant uuid,
    upload_only boolean DEFAULT false NOT NULL,
    upload_only_since timestamp with time zone,
    CONSTRAINT auth_session_device_id_check CHECK (((device_id IS NULL) OR (device_id ~ '^[A-Za-z0-9_-]{1,64}$'::text))),
    CONSTRAINT auth_session_kind_check CHECK ((kind = ANY (ARRAY['device'::text, 'console'::text]))),
    CONSTRAINT auth_session_via_check CHECK ((via = ANY (ARRAY['link'::text, 'invite'::text, 'join'::text, 'refresh'::text])))
);

ALTER TABLE ONLY public.auth_session FORCE ROW LEVEL SECURITY;

CREATE TABLE public.badge_provider_config (
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    config jsonb NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.badge_provider_config FORCE ROW LEVEL SECURITY;

CREATE TABLE public.badge_scan (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    lead_id uuid NOT NULL,
    event_id uuid NOT NULL,
    payload text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    last_error text,
    provider text,
    provider_ref text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    next_attempt_at timestamp with time zone,
    CONSTRAINT badge_scan_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'resolved'::text, 'not_found'::text, 'failed'::text, 'no_provider'::text])))
);

ALTER TABLE ONLY public.badge_scan FORCE ROW LEVEL SECURITY;

CREATE TABLE public.badge_source (
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    kind text NOT NULL,
    camera_default text DEFAULT 'badge'::text NOT NULL,
    sample jsonb,
    decided_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT badge_source_camera_default_check CHECK ((camera_default = ANY (ARRAY['badge'::text, 'card'::text]))),
    CONSTRAINT badge_source_decided_by_check CHECK ((length(decided_by) <= 200)),
    CONSTRAINT badge_source_kind_check CHECK ((kind = ANY (ARRAY['vcard'::text, 'pretix'::text, 'id_only'::text, 'none'::text]))),
    CONSTRAINT badge_source_sample_check CHECK (((sample IS NULL) OR ((jsonb_typeof(sample) = 'object'::text) AND (length((sample)::text) <= 4000))))
);

ALTER TABLE ONLY public.badge_source FORCE ROW LEVEL SECURITY;

CREATE TABLE public.billing_account (
    tenant_id uuid NOT NULL,
    stripe_customer_id text NOT NULL,
    livemode boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.billing_account FORCE ROW LEVEL SECURITY;

CREATE TABLE public.billing_alert (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    licence_id uuid,
    detail text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    CONSTRAINT billing_alert_detail_check CHECK ((length(detail) <= 500)),
    CONSTRAINT billing_alert_kind_check CHECK ((kind = ANY (ARRAY['duplicate_pass'::text, 'refund_failed'::text, 'amount_mismatch'::text, 'customer_mismatch'::text, 'session_mismatch'::text, 'reconcile_failed'::text])))
);

ALTER TABLE ONLY public.billing_alert FORCE ROW LEVEL SECURITY;

CREATE TABLE public.billing_invoice (
    tenant_id uuid NOT NULL,
    id text NOT NULL,
    licence_id uuid,
    number text,
    status text NOT NULL,
    amount_due integer DEFAULT 0 NOT NULL,
    amount_paid integer DEFAULT 0 NOT NULL,
    currency text NOT NULL,
    hosted_invoice_url text,
    invoice_pdf text,
    issued_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT billing_invoice_id_check CHECK ((id ~ '^in_[A-Za-z0-9_]{1,250}$'::text))
);

ALTER TABLE ONLY public.billing_invoice FORCE ROW LEVEL SECURITY;

CREATE TABLE public.booth_signal (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid NOT NULL,
    kind text NOT NULL,
    lead_id uuid,
    source_id text NOT NULL,
    dedupe_key text NOT NULL,
    recipients uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    actor_user_id uuid,
    actor_label text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone,
    CONSTRAINT booth_signal_actor_label_check CHECK ((length(actor_label) <= 100)),
    CONSTRAINT booth_signal_dedupe_key_check CHECK ((dedupe_key ~ '^[A-Za-z0-9._:@-]{1,200}$'::text)),
    CONSTRAINT booth_signal_kind_check CHECK ((kind = ANY (ARRAY['handover'::text, 'mention'::text, 'help'::text, 'key_account'::text, 'top_lead'::text]))),
    CONSTRAINT booth_signal_recipients_check CHECK ((cardinality(recipients) <= 200)),
    CONSTRAINT booth_signal_source_id_check CHECK ((source_id ~ '^[A-Za-z0-9._:@-]{1,200}$'::text))
);

ALTER TABLE ONLY public.booth_signal FORCE ROW LEVEL SECURITY;

CREATE TABLE public.booth_signal_delivery (
    tenant_id uuid NOT NULL,
    signal_id uuid NOT NULL,
    channel text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    lease_until timestamp with time zone,
    last_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    done_at timestamp with time zone,
    CONSTRAINT booth_signal_delivery_channel_check CHECK ((channel ~ '^[a-z][a-z0-9_.-]{0,39}$'::text)),
    CONSTRAINT booth_signal_delivery_last_error_check CHECK ((length(last_error) <= 300)),
    CONSTRAINT booth_signal_delivery_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'delivering'::text, 'retrying'::text, 'succeeded'::text, 'skipped'::text, 'dead'::text])))
);

ALTER TABLE ONLY public.booth_signal_delivery FORCE ROW LEVEL SECURITY;

CREATE TABLE public.booth_signal_open_count (
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    kind text NOT NULL,
    day date NOT NULL,
    opened integer DEFAULT 0 NOT NULL,
    CONSTRAINT booth_signal_open_count_kind_check CHECK ((kind = ANY (ARRAY['handover'::text, 'mention'::text, 'help'::text, 'key_account'::text, 'top_lead'::text]))),
    CONSTRAINT booth_signal_open_count_opened_check CHECK ((opened >= 0))
);

ALTER TABLE ONLY public.booth_signal_open_count FORCE ROW LEVEL SECURITY;

CREATE TABLE public.brand_asset (
    tenant_id uuid NOT NULL,
    sha256 text NOT NULL,
    content_type text NOT NULL,
    bytes bytea NOT NULL,
    size integer NOT NULL,
    width integer NOT NULL,
    height integer NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT brand_asset_content_type_check CHECK ((content_type = ANY (ARRAY['image/svg+xml'::text, 'image/png'::text]))),
    CONSTRAINT brand_asset_created_by_check CHECK ((length(created_by) <= 200)),
    CONSTRAINT brand_asset_height_check CHECK (((height >= 1) AND (height <= 20000))),
    CONSTRAINT brand_asset_sha256_check CHECK ((sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT brand_asset_size_check CHECK (((size >= 1) AND (size <= 524288))),
    CONSTRAINT brand_asset_width_check CHECK (((width >= 1) AND (width <= 20000)))
);

ALTER TABLE ONLY public.brand_asset FORCE ROW LEVEL SECURITY;

CREATE TABLE public.brand_logo (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid,
    light text NOT NULL,
    light_png text NOT NULL,
    dark text,
    dark_png text,
    version integer DEFAULT 1 NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT brand_logo_check CHECK (((dark IS NULL) = (dark_png IS NULL))),
    CONSTRAINT brand_logo_updated_by_check CHECK ((length(updated_by) <= 200))
);

ALTER TABLE ONLY public.brand_logo FORCE ROW LEVEL SECURITY;

CREATE TABLE public.brand_setting (
    tenant_id uuid NOT NULL,
    accent text,
    version integer DEFAULT 1 NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT brand_setting_accent_check CHECK ((accent ~ '^#[0-9A-F]{6}$'::text)),
    CONSTRAINT brand_setting_updated_by_check CHECK ((length(updated_by) <= 200))
);

ALTER TABLE ONLY public.brand_setting FORCE ROW LEVEL SECURITY;

CREATE TABLE public.conflict_log (
    tenant_id uuid NOT NULL,
    id bigint NOT NULL,
    entity text NOT NULL,
    entity_id uuid NOT NULL,
    field text NOT NULL,
    losing_value jsonb,
    losing_hlc text NOT NULL,
    winning_hlc text NOT NULL,
    side text NOT NULL,
    device_id text NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT conflict_log_side_check CHECK ((side = ANY (ARRAY['incoming'::text, 'overwritten'::text])))
);

ALTER TABLE ONLY public.conflict_log FORCE ROW LEVEL SECURITY;

ALTER TABLE public.conflict_log ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.conflict_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.consent_history (
    tenant_id uuid NOT NULL,
    id bigint NOT NULL,
    lead_id uuid NOT NULL,
    purpose text NOT NULL,
    change text NOT NULL,
    method text,
    notice_version text,
    device_time timestamp with time zone,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    language text,
    ip text,
    doi_cycle integer,
    message_id uuid,
    recipient_hash text,
    recorded_by text,
    CONSTRAINT consent_history_change_check CHECK ((change = ANY (ARRAY['given'::text, 'withdrawn'::text, 'doi_confirmed'::text, 'doi_declined'::text, 'doi_expired'::text, 'refused'::text, 'shown_no_answer'::text]))),
    CONSTRAINT consent_history_recorded_by_check CHECK ((length(recorded_by) <= 200))
);

ALTER TABLE ONLY public.consent_history FORCE ROW LEVEL SECURITY;

ALTER TABLE public.consent_history ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.consent_history_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.consent_record (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    lead_id uuid NOT NULL,
    purpose text NOT NULL,
    legal_basis text NOT NULL,
    notice_version text,
    notice_id uuid,
    language text,
    method text NOT NULL,
    given_at timestamp with time zone NOT NULL,
    withdrawn_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    at_capture boolean DEFAULT false NOT NULL,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    recorded_by text,
    has_signature boolean DEFAULT false NOT NULL,
    text_version_id uuid GENERATED ALWAYS AS (notice_id) STORED,
    doi_status text DEFAULT 'not_required'::text NOT NULL,
    doi_due_at timestamp with time zone,
    doi_block text,
    doi_sent_at timestamp with time zone,
    doi_reminded_at timestamp with time zone,
    doi_expires_at timestamp with time zone,
    doi_language text,
    doi_confirmed_at timestamp with time zone,
    doi_ip text,
    doi_declined_at timestamp with time zone,
    doi_cycle integer DEFAULT 0 NOT NULL,
    doi_recipient_hash text,
    doi_message_id uuid,
    doi_version text,
    doi_mail_language text,
    doi_retry_at timestamp with time zone,
    question_version text,
    question_id uuid,
    question_builtin boolean,
    CONSTRAINT consent_record_doi_language_check CHECK ((doi_language = ANY (ARRAY['de'::text, 'en'::text]))),
    CONSTRAINT consent_record_doi_mail_language_check CHECK ((doi_mail_language = ANY (ARRAY['de'::text, 'en'::text]))),
    CONSTRAINT consent_record_doi_status_check CHECK ((doi_status = ANY (ARRAY['not_required'::text, 'held'::text, 'pending'::text, 'confirmed'::text, 'declined'::text, 'expired'::text]))),
    CONSTRAINT consent_record_legal_basis_check CHECK ((legal_basis = ANY (ARRAY['consent'::text, 'legitimate_interest'::text]))),
    CONSTRAINT consent_record_method_check CHECK ((method = ANY (ARRAY['checkbox'::text, 'signature'::text, 'notice'::text, 'spoken'::text, 'visitor_screen'::text]))),
    CONSTRAINT consent_record_purpose_check CHECK ((purpose = ANY (ARRAY['lead_capture'::text, 'marketing_email'::text, 'partner_sharing'::text]))),
    CONSTRAINT consent_record_question_version_check CHECK ((length(question_version) <= 64))
);

ALTER TABLE ONLY public.consent_record FORCE ROW LEVEL SECURITY;

CREATE VIEW public.consent_text_current WITH (security_invoker='true') AS
 SELECT DISTINCT ON (tenant_id, purpose, language) tenant_id,
    id,
    purpose,
    language,
    version,
    body,
    valid_from
   FROM public.consent_notice n
  WHERE (valid_from <= now())
  ORDER BY tenant_id, purpose, language, valid_from DESC, created_at DESC;

CREATE TABLE public.contact (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    fields jsonb NOT NULL,
    organization_id uuid,
    merged_into uuid,
    lease_until timestamp with time zone,
    lease_owner text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL
);

ALTER TABLE ONLY public.contact FORCE ROW LEVEL SECURITY;

CREATE TABLE public.crm_consent_update (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    lead_id uuid NOT NULL,
    change text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    detail text,
    attempts integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    done_at timestamp with time zone,
    CONSTRAINT crm_consent_update_change_check CHECK ((change = ANY (ARRAY['confirmed'::text, 'withdrawn'::text]))),
    CONSTRAINT crm_consent_update_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'done'::text, 'failed'::text, 'not_applicable'::text])))
);

ALTER TABLE ONLY public.crm_consent_update FORCE ROW LEVEL SECURITY;

CREATE TABLE public.crm_entity_link (
    tenant_id uuid NOT NULL,
    integration_key text NOT NULL,
    entity text NOT NULL,
    entity_id uuid NOT NULL,
    remote_object text NOT NULL,
    remote_id text NOT NULL,
    last_synced_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT crm_entity_link_entity_check CHECK ((entity = ANY (ARRAY['contact'::text, 'organization'::text])))
);

ALTER TABLE ONLY public.crm_entity_link FORCE ROW LEVEL SECURITY;

CREATE TABLE public.crm_erasure (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    dsar_id uuid,
    integration_key text NOT NULL,
    integration_kind text NOT NULL,
    remote_object text NOT NULL,
    remote_id text NOT NULL,
    status text NOT NULL,
    detail text,
    attempts integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    done_at timestamp with time zone,
    CONSTRAINT crm_erasure_integration_key_check CHECK ((integration_key ~ '^[A-Za-z0-9_-]{1,64}$'::text)),
    CONSTRAINT crm_erasure_remote_id_check CHECK ((remote_id ~ '^[A-Za-z0-9_.:-]{1,128}$'::text)),
    CONSTRAINT crm_erasure_remote_object_check CHECK ((remote_object ~ '^[A-Za-z0-9_]{1,80}$'::text)),
    CONSTRAINT crm_erasure_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'done'::text, 'failed'::text, 'not_applicable'::text, 'skipped_existing'::text, 'deferred'::text])))
);

ALTER TABLE ONLY public.crm_erasure FORCE ROW LEVEL SECURITY;

CREATE TABLE public.crm_health (
    tenant_id uuid NOT NULL,
    integration_key text NOT NULL,
    failing_since timestamp with time zone,
    last_error_code text,
    last_ok_at timestamp with time zone,
    CONSTRAINT crm_health_last_error_code_check CHECK ((length(last_error_code) <= 100))
);

ALTER TABLE ONLY public.crm_health FORCE ROW LEVEL SECURITY;

CREATE TABLE public.crm_incident (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    integration_key text NOT NULL,
    cause text NOT NULL,
    error_code text,
    started_at timestamp with time zone NOT NULL,
    opened_at timestamp with time zone DEFAULT now() NOT NULL,
    closed_at timestamp with time zone,
    paused_leads integer DEFAULT 0 NOT NULL,
    sent_after integer DEFAULT 0 NOT NULL,
    reconnect_mail_at timestamp with time zone,
    reconnect_mail_to integer,
    CONSTRAINT crm_incident_cause_check CHECK ((cause = ANY (ARRAY['unavailable'::text, 'auth'::text]))),
    CONSTRAINT crm_incident_error_code_check CHECK ((length(error_code) <= 100))
);

ALTER TABLE ONLY public.crm_incident FORCE ROW LEVEL SECURITY;

CREATE TABLE public.crm_link (
    tenant_id uuid NOT NULL,
    integration text NOT NULL,
    idem_key text NOT NULL,
    crm_id text,
    action text,
    begun_at timestamp with time zone DEFAULT now() NOT NULL,
    committed_at timestamp with time zone,
    remote_object text,
    patched text[],
    owner text,
    lease_until timestamp with time zone,
    CONSTRAINT crm_link_action_check CHECK ((action = ANY (ARRAY['created'::text, 'updated'::text])))
);

ALTER TABLE ONLY public.crm_link FORCE ROW LEVEL SECURITY;

CREATE TABLE public.crm_mapping (
    tenant_id uuid NOT NULL,
    integration_id uuid NOT NULL,
    version integer NOT NULL,
    status text NOT NULL,
    doc jsonb NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    activated_by text,
    activated_at timestamp with time zone,
    CONSTRAINT crm_mapping_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'active'::text, 'retired'::text])))
);

ALTER TABLE ONLY public.crm_mapping FORCE ROW LEVEL SECURITY;

CREATE TABLE public.crm_rate_limit (
    tenant_id uuid NOT NULL,
    integration_key text NOT NULL,
    bucket text NOT NULL,
    tokens double precision NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    paused_until timestamp with time zone,
    pause_reason text
);

ALTER TABLE ONLY public.crm_rate_limit FORCE ROW LEVEL SECURITY;

CREATE TABLE public.crm_schema_cache (
    tenant_id uuid NOT NULL,
    integration_id uuid NOT NULL,
    schema jsonb NOT NULL,
    fetched_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.crm_schema_cache FORCE ROW LEVEL SECURITY;

CREATE TABLE public.crm_written (
    tenant_id uuid NOT NULL,
    integration_key text NOT NULL,
    remote_object text NOT NULL,
    remote_id text NOT NULL,
    target text NOT NULL,
    value_hash text NOT NULL,
    lead_id uuid,
    written_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT crm_written_value_hash_check CHECK ((value_hash ~ '^[0-9a-f]{32}$'::text))
);

ALTER TABLE ONLY public.crm_written FORCE ROW LEVEL SECURITY;

CREATE TABLE public.device (
    tenant_id uuid NOT NULL,
    id text NOT NULL,
    principal text NOT NULL,
    app_version text,
    first_seen timestamp with time zone DEFAULT now() NOT NULL,
    last_seen timestamp with time zone DEFAULT now() NOT NULL,
    wipe_requested_at timestamp with time zone,
    wipe_requested_by text,
    wiped_at timestamp with time zone,
    pending_count integer,
    pending_reported_at timestamp with time zone,
    CONSTRAINT device_id_check CHECK ((id ~ '^[A-Za-z0-9_-]{1,64}$'::text)),
    CONSTRAINT device_pending_count_check CHECK (((pending_count IS NULL) OR ((pending_count >= 0) AND (pending_count <= 1000000))))
);

ALTER TABLE ONLY public.device FORCE ROW LEVEL SECURITY;

CREATE TABLE public.device_activity (
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    day date NOT NULL,
    device_id text NOT NULL,
    first_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.device_activity FORCE ROW LEVEL SECURITY;

CREATE TABLE public.dsar_request (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    status text NOT NULL,
    subject_hash text NOT NULL,
    subject_hint text NOT NULL,
    lead_count integer DEFAULT 0 NOT NULL,
    result jsonb DEFAULT '{}'::jsonb NOT NULL,
    requested_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    lead_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    verification jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT dsar_request_kind_check CHECK ((kind = ANY (ARRAY['access'::text, 'erasure'::text]))),
    CONSTRAINT dsar_request_status_check CHECK ((status = ANY (ARRAY['done'::text, 'failed'::text]))),
    CONSTRAINT dsar_request_subject_hash_check CHECK ((subject_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT dsar_request_subject_hint_check CHECK ((length(subject_hint) <= 80))
);

ALTER TABLE ONLY public.dsar_request FORCE ROW LEVEL SECURITY;

CREATE TABLE public.email_asset (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    filename text NOT NULL,
    content_type text NOT NULL,
    bytes bytea NOT NULL,
    size integer NOT NULL,
    sha256 text NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    event_id uuid,
    CONSTRAINT email_asset_content_type_check CHECK ((content_type = ANY (ARRAY['application/pdf'::text, 'image/png'::text, 'image/jpeg'::text]))),
    CONSTRAINT email_asset_filename_check CHECK ((filename ~ '^[A-Za-z0-9 ._()-]{1,120}$'::text)),
    CONSTRAINT email_asset_size_check CHECK (((size >= 1) AND (size <= 2097152)))
);

ALTER TABLE ONLY public.email_asset FORCE ROW LEVEL SECURITY;

CREATE TABLE public.email_message (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    lead_id uuid NOT NULL,
    event_id uuid NOT NULL,
    template_version integer NOT NULL,
    variant text NOT NULL,
    language text NOT NULL,
    recipient_hash text NOT NULL,
    subject text NOT NULL,
    body text NOT NULL,
    attachments jsonb DEFAULT '[]'::jsonb NOT NULL,
    status text NOT NULL,
    provider text,
    provider_message_id text,
    error text,
    attempts integer DEFAULT 0 NOT NULL,
    idempotency_key text NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    sent_at timestamp with time zone,
    unsubscribed_at timestamp with time zone,
    kind text DEFAULT 'followup'::text NOT NULL,
    consent_id uuid,
    from_address text,
    bounced_at timestamp with time zone,
    complained_at timestamp with time zone,
    claimed_at timestamp with time zone,
    CONSTRAINT email_message_idempotency_key_check CHECK ((idempotency_key ~ '^[A-Za-z0-9_-]{8,64}$'::text)),
    CONSTRAINT email_message_kind_check CHECK ((kind = ANY (ARRAY['followup'::text, 'doi'::text, 'doi_reminder'::text, 'notice'::text]))),
    CONSTRAINT email_message_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'sending'::text, 'sent'::text, 'failed'::text])))
);

ALTER TABLE ONLY public.email_message FORCE ROW LEVEL SECURITY;

CREATE TABLE public.email_template (
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    doc jsonb NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    updated_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.email_template FORCE ROW LEVEL SECURITY;

CREATE TABLE public.event_cost (
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    currency text DEFAULT 'EUR'::text NOT NULL,
    total_cents bigint NOT NULL,
    stand_space_cents bigint,
    stand_build_cents bigint,
    travel_cents bigint,
    staff_cents bigint,
    other_cents bigint,
    version integer DEFAULT 1 NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT event_cost_currency_check CHECK ((currency = 'EUR'::text)),
    CONSTRAINT event_cost_lines_sum CHECK (((num_nulls(stand_space_cents, stand_build_cents, travel_cents, staff_cents, other_cents) = 5) OR (total_cents = ((((COALESCE(stand_space_cents, (0)::bigint) + COALESCE(stand_build_cents, (0)::bigint)) + COALESCE(travel_cents, (0)::bigint)) + COALESCE(staff_cents, (0)::bigint)) + COALESCE(other_cents, (0)::bigint))))),
    CONSTRAINT event_cost_other_cents_check CHECK (((other_cents >= 0) AND (other_cents <= '10000000000'::bigint))),
    CONSTRAINT event_cost_staff_cents_check CHECK (((staff_cents >= 0) AND (staff_cents <= '10000000000'::bigint))),
    CONSTRAINT event_cost_stand_build_cents_check CHECK (((stand_build_cents >= 0) AND (stand_build_cents <= '10000000000'::bigint))),
    CONSTRAINT event_cost_stand_space_cents_check CHECK (((stand_space_cents >= 0) AND (stand_space_cents <= '10000000000'::bigint))),
    CONSTRAINT event_cost_total_cents_check CHECK (((total_cents >= 0) AND (total_cents <= '10000000000'::bigint))),
    CONSTRAINT event_cost_travel_cents_check CHECK (((travel_cents >= 0) AND (travel_cents <= '10000000000'::bigint))),
    CONSTRAINT event_cost_updated_by_check CHECK ((length(updated_by) <= 200))
);

ALTER TABLE ONLY public.event_cost FORCE ROW LEVEL SECURITY;

CREATE TABLE public.extraction_run (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL,
    lead_id uuid,
    trigger text NOT NULL,
    input_hash text NOT NULL,
    model text NOT NULL,
    route text NOT NULL,
    region text NOT NULL,
    prompt_version text NOT NULL,
    fallback_used boolean DEFAULT false NOT NULL,
    authoritative boolean DEFAULT true NOT NULL,
    fields jsonb DEFAULT '{}'::jsonb NOT NULL,
    needs_review text[] DEFAULT '{}'::text[] NOT NULL,
    review_reasons text[] DEFAULT '{}'::text[] NOT NULL,
    timings jsonb DEFAULT '{}'::jsonb NOT NULL,
    in_tok integer DEFAULT 0 NOT NULL,
    out_tok integer DEFAULT 0 NOT NULL,
    cached_tok integer DEFAULT 0 NOT NULL,
    cost_usd numeric(12,8) DEFAULT 0 NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text,
    CONSTRAINT extraction_run_trigger_check CHECK ((trigger = ANY (ARRAY['api'::text, 'backfill'::text])))
);

ALTER TABLE ONLY public.extraction_run FORCE ROW LEVEL SECURITY;

CREATE TABLE public.followup_draft (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    lead_id uuid NOT NULL,
    created_by text NOT NULL,
    created_by_user_id uuid,
    model text NOT NULL,
    route text NOT NULL,
    region text NOT NULL,
    prompt_version text NOT NULL,
    language text NOT NULL,
    options jsonb DEFAULT '{}'::jsonb NOT NULL,
    marketing text NOT NULL,
    subject text NOT NULL,
    body text NOT NULL,
    segments jsonb DEFAULT '[]'::jsonb NOT NULL,
    flagged integer DEFAULT 0 NOT NULL,
    withheld integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    sent_at timestamp with time zone,
    sent_by text,
    sent_note_id uuid,
    sent_subject text,
    sent_body text,
    CONSTRAINT followup_draft_body_check CHECK ((length(body) <= 8000)),
    CONSTRAINT followup_draft_flagged_check CHECK ((flagged >= 0)),
    CONSTRAINT followup_draft_language_check CHECK ((language ~ '^[a-z]{2}$'::text)),
    CONSTRAINT followup_draft_marketing_check CHECK ((marketing = ANY (ARRAY['confirmed'::text, 'requested_only'::text]))),
    CONSTRAINT followup_draft_model_check CHECK ((length(model) <= 100)),
    CONSTRAINT followup_draft_prompt_version_check CHECK ((length(prompt_version) <= 100)),
    CONSTRAINT followup_draft_region_check CHECK ((region = ANY (ARRAY['eu'::text, 'sovereign'::text, 'global'::text, 'us'::text]))),
    CONSTRAINT followup_draft_route_check CHECK ((length(route) <= 100)),
    CONSTRAINT followup_draft_sent_body_check CHECK ((length(sent_body) <= 8000)),
    CONSTRAINT followup_draft_sent_subject_check CHECK ((length(sent_subject) <= 300)),
    CONSTRAINT followup_draft_subject_check CHECK ((length(subject) <= 300)),
    CONSTRAINT followup_draft_withheld_check CHECK ((withheld >= 0))
);

ALTER TABLE ONLY public.followup_draft FORCE ROW LEVEL SECURITY;

CREATE TABLE public.followup_draft_quota (
    tenant_id uuid NOT NULL,
    lead_id uuid NOT NULL,
    day date DEFAULT CURRENT_DATE NOT NULL,
    n integer DEFAULT 1 NOT NULL,
    CONSTRAINT followup_draft_quota_n_check CHECK ((n >= 0))
);

ALTER TABLE ONLY public.followup_draft_quota FORCE ROW LEVEL SECURITY;

CREATE TABLE public.import_job (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid NOT NULL,
    organiser text NOT NULL,
    organiser_key text NOT NULL,
    file_name text NOT NULL,
    file_kind text NOT NULL,
    status text DEFAULT 'uploading'::text NOT NULL,
    bytes_expected integer NOT NULL,
    parts_expected integer NOT NULL,
    parts_received integer DEFAULT 0 NOT NULL,
    headers text[],
    row_count integer,
    mapping jsonb,
    options jsonb DEFAULT '{}'::jsonb NOT NULL,
    summary jsonb,
    error text,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    imported_at timestamp with time zone,
    imported_by text,
    undo_until timestamp with time zone,
    undone_at timestamp with time zone,
    undone_by text,
    purge_after timestamp with time zone DEFAULT (now() + '30 days'::interval) NOT NULL,
    CONSTRAINT import_job_bytes_expected_check CHECK (((bytes_expected >= 1) AND (bytes_expected <= 10485760))),
    CONSTRAINT import_job_error_check CHECK ((length(error) <= 500)),
    CONSTRAINT import_job_file_kind_check CHECK ((file_kind = ANY (ARRAY['csv'::text, 'xlsx'::text]))),
    CONSTRAINT import_job_file_name_check CHECK (((length(file_name) >= 1) AND (length(file_name) <= 200))),
    CONSTRAINT import_job_organiser_check CHECK (((length(organiser) >= 1) AND (length(organiser) <= 80))),
    CONSTRAINT import_job_organiser_key_check CHECK ((organiser_key ~ '^[a-z0-9-]{1,80}$'::text)),
    CONSTRAINT import_job_parts_expected_check CHECK (((parts_expected >= 1) AND (parts_expected <= 64))),
    CONSTRAINT import_job_status_check CHECK ((status = ANY (ARRAY['uploading'::text, 'parsed'::text, 'imported'::text, 'undone'::text, 'failed'::text])))
);

ALTER TABLE ONLY public.import_job FORCE ROW LEVEL SECURITY;

CREATE TABLE public.import_mapping (
    tenant_id uuid NOT NULL,
    organiser_key text NOT NULL,
    organiser text NOT NULL,
    mapping jsonb NOT NULL,
    headers text[] DEFAULT '{}'::text[] NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT import_mapping_mapping_check CHECK (((jsonb_typeof(mapping) = 'object'::text) AND (length((mapping)::text) <= 8000))),
    CONSTRAINT import_mapping_organiser_check CHECK (((length(organiser) >= 1) AND (length(organiser) <= 80))),
    CONSTRAINT import_mapping_organiser_key_check CHECK ((organiser_key ~ '^[a-z0-9-]{1,80}$'::text))
);

ALTER TABLE ONLY public.import_mapping FORCE ROW LEVEL SECURITY;

CREATE TABLE public.import_part (
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    n integer NOT NULL,
    data bytea NOT NULL,
    CONSTRAINT import_part_data_check CHECK ((length(data) <= 786432)),
    CONSTRAINT import_part_n_check CHECK (((n >= 0) AND (n <= 63)))
);

ALTER TABLE ONLY public.import_part FORCE ROW LEVEL SECURITY;

CREATE TABLE public.import_row (
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    n integer NOT NULL,
    cells text[] NOT NULL,
    outcome text,
    reason text,
    lead_id uuid,
    before_contact jsonb,
    after_version bigint,
    undone boolean DEFAULT false NOT NULL,
    fingerprint text,
    CONSTRAINT import_row_fingerprint_check CHECK (((fingerprint IS NULL) OR (fingerprint ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT import_row_outcome_check CHECK ((outcome = ANY (ARRAY['matched'::text, 'created'::text, 'duplicate'::text, 'error'::text, 'skipped'::text]))),
    CONSTRAINT import_row_reason_check CHECK ((length(reason) <= 300))
);

ALTER TABLE ONLY public.import_row FORCE ROW LEVEL SECURITY;

CREATE TABLE public.integration (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    auth_kind text NOT NULL,
    status text NOT NULL,
    name text NOT NULL,
    account_id text,
    instance_url text,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    secret bytea,
    token_expires_at timestamp with time zone,
    scopes text[],
    last_error text,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    connected_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    CONSTRAINT integration_auth_kind_check CHECK ((auth_kind = ANY (ARRAY['oauth'::text, 'private_app'::text]))),
    CONSTRAINT integration_kind_check CHECK ((kind = ANY (ARRAY['hubspot'::text, 'salesforce'::text]))),
    CONSTRAINT integration_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'error'::text, 'disconnected'::text])))
);

ALTER TABLE ONLY public.integration FORCE ROW LEVEL SECURITY;

CREATE TABLE public.invite (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL,
    secret_hash text NOT NULL,
    user_id uuid NOT NULL,
    email text NOT NULL,
    event_id uuid,
    role text NOT NULL,
    language text NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    uses integer DEFAULT 0 NOT NULL,
    last_used_at timestamp with time zone,
    message_id text,
    CONSTRAINT invite_language_check CHECK ((language = ANY (ARRAY['de'::text, 'en'::text])))
);

ALTER TABLE ONLY public.invite FORCE ROW LEVEL SECURITY;

CREATE TABLE public.join_code (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL,
    secret_hash text NOT NULL,
    event_id uuid NOT NULL,
    valid_until timestamp with time zone NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone,
    uses integer DEFAULT 0 NOT NULL,
    max_uses integer DEFAULT 200 NOT NULL,
    CONSTRAINT join_code_max_uses_check CHECK (((max_uses >= 1) AND (max_uses <= 2000)))
);

ALTER TABLE ONLY public.join_code FORCE ROW LEVEL SECURITY;

CREATE TABLE public.key_account_rule (
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    mode text DEFAULT 'owned'::text NOT NULL,
    field_name text,
    field_value text,
    list_domains text[] DEFAULT '{}'::text[] NOT NULL,
    list_names text[] DEFAULT '{}'::text[] NOT NULL,
    alerts_enabled boolean DEFAULT true NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_by text,
    list_lines text[] DEFAULT '{}'::text[] NOT NULL,
    CONSTRAINT key_account_rule_check CHECK (((mode <> 'field'::text) OR ((field_name IS NOT NULL) AND (field_value IS NOT NULL)))),
    CONSTRAINT key_account_rule_field_name_check CHECK ((field_name ~ '^[A-Za-z][A-Za-z0-9_.]{0,79}$'::text)),
    CONSTRAINT key_account_rule_field_value_check CHECK ((length(field_value) <= 200)),
    CONSTRAINT key_account_rule_list_domains_check CHECK ((cardinality(list_domains) <= 5000)),
    CONSTRAINT key_account_rule_list_lines_check CHECK ((cardinality(list_lines) <= 5000)),
    CONSTRAINT key_account_rule_list_names_check CHECK ((cardinality(list_names) <= 5000)),
    CONSTRAINT key_account_rule_mode_check CHECK ((mode = ANY (ARRAY['owned'::text, 'field'::text, 'list'::text])))
);

ALTER TABLE ONLY public.key_account_rule FORCE ROW LEVEL SECURITY;

CREATE TABLE public.lead_account (
    tenant_id uuid NOT NULL,
    lead_id uuid NOT NULL,
    event_id uuid NOT NULL,
    status text NOT NULL,
    reason text,
    crm_key text,
    account_ref text,
    account_name text,
    account_domain text,
    owner_ref text,
    owner_user_id uuid,
    score real,
    key_account boolean DEFAULT false NOT NULL,
    signal_id uuid,
    matched_at timestamp with time zone DEFAULT now() NOT NULL,
    confirmed_by text,
    confirmed_at timestamp with time zone,
    CONSTRAINT lead_account_account_domain_check CHECK ((length(account_domain) <= 253)),
    CONSTRAINT lead_account_account_name_check CHECK ((length(account_name) <= 300)),
    CONSTRAINT lead_account_account_ref_check CHECK ((length(account_ref) <= 100)),
    CONSTRAINT lead_account_confirmed_by_check CHECK ((length(confirmed_by) <= 200)),
    CONSTRAINT lead_account_crm_key_check CHECK ((length(crm_key) <= 100)),
    CONSTRAINT lead_account_owner_ref_check CHECK ((length(owner_ref) <= 100)),
    CONSTRAINT lead_account_reason_check CHECK ((length(reason) <= 60)),
    CONSTRAINT lead_account_status_check CHECK ((status = ANY (ARRAY['matched'::text, 'possible'::text, 'none'::text, 'off'::text])))
);

ALTER TABLE ONLY public.lead_account FORCE ROW LEVEL SECURITY;

CREATE TABLE public.lead_entity (
    tenant_id uuid NOT NULL,
    lead_id uuid NOT NULL,
    contact_id uuid NOT NULL,
    organization_id uuid,
    decided_by text NOT NULL,
    score numeric(4,3),
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    person_id uuid,
    CONSTRAINT lead_entity_decided_by_check CHECK ((decided_by = ANY (ARRAY['auto'::text, 'new'::text, 'human'::text])))
);

ALTER TABLE ONLY public.lead_entity FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE public.lead_rev_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

CREATE TABLE public.lead_sync (
    tenant_id uuid NOT NULL,
    lead_id uuid NOT NULL,
    target text DEFAULT 'crm'::text NOT NULL,
    status text NOT NULL,
    crm_id text,
    action text,
    reason text,
    attempts integer DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    error_code text,
    error_detail jsonb,
    integration_key text,
    crm_object text,
    lease_until timestamp with time zone,
    lease_owner text,
    edited_fields text[],
    rev bigint DEFAULT 0 NOT NULL,
    change_xid xid8,
    incident_id uuid,
    field_overrides jsonb,
    force_fields text[],
    notes_changed_at timestamp with time zone,
    notes_rev integer DEFAULT 0 NOT NULL,
    outage_attempts integer DEFAULT 0 NOT NULL,
    outage_since timestamp with time zone,
    CONSTRAINT lead_sync_action_check CHECK ((action = ANY (ARRAY['created'::text, 'updated'::text]))),
    CONSTRAINT lead_sync_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'synced'::text, 'error'::text, 'review'::text, 'paused'::text, 'csv_only'::text])))
);

ALTER TABLE ONLY public.lead_sync FORCE ROW LEVEL SECURITY;

CREATE TABLE public.lead_task (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    lead_id uuid NOT NULL,
    owner_user_id uuid,
    text text NOT NULL,
    due_on date,
    source text DEFAULT 'call_note'::text NOT NULL,
    note_id uuid,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    done_at timestamp with time zone,
    CONSTRAINT lead_task_source_check CHECK ((source = ANY (ARRAY['call_note'::text, 'note'::text]))),
    CONSTRAINT lead_task_text_check CHECK (((length(text) >= 1) AND (length(text) <= 300)))
);

ALTER TABLE ONLY public.lead_task FORCE ROW LEVEL SECURITY;

CREATE TABLE public.licence (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    plan_key text NOT NULL,
    status text NOT NULL,
    event_id uuid,
    staff_limit integer,
    device_limit integer,
    seats integer,
    grace_days integer DEFAULT 0 NOT NULL,
    valid_from timestamp with time zone,
    valid_until timestamp with time zone,
    amount_cents integer NOT NULL,
    currency text NOT NULL,
    checkout_session_id text,
    stripe_payment_intent text,
    stripe_subscription_id text,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    activated_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    covers_starts_on date,
    covers_ends_on date,
    time_zone text,
    stripe_state_at bigint DEFAULT 0 NOT NULL,
    disputed_from text,
    CONSTRAINT licence_amount_cents_check CHECK ((amount_cents >= 0)),
    CONSTRAINT licence_check CHECK (((kind = 'event_pass'::text) = (event_id IS NOT NULL))),
    CONSTRAINT licence_currency_check CHECK ((currency ~ '^[a-z]{3}$'::text)),
    CONSTRAINT licence_device_limit_check CHECK (((device_limit IS NULL) OR ((device_limit >= 1) AND (device_limit <= 10000)))),
    CONSTRAINT licence_grace_days_check CHECK (((grace_days >= 0) AND (grace_days <= 90))),
    CONSTRAINT licence_kind_check CHECK ((kind = ANY (ARRAY['event_pass'::text, 'seat_pool'::text, 'device_pool'::text]))),
    CONSTRAINT licence_plan_key_check CHECK ((plan_key ~ '^[a-z0-9_-]{1,64}$'::text)),
    CONSTRAINT licence_seats_check CHECK (((seats IS NULL) OR ((seats >= 1) AND (seats <= 10000)))),
    CONSTRAINT licence_staff_limit_check CHECK (((staff_limit IS NULL) OR ((staff_limit >= 1) AND (staff_limit <= 10000)))),
    CONSTRAINT licence_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'past_due'::text, 'expired'::text, 'cancelled'::text, 'refunded'::text, 'disputed'::text])))
);

ALTER TABLE ONLY public.licence FORCE ROW LEVEL SECURITY;

CREATE TABLE public.licence_payment (
    tenant_id uuid NOT NULL,
    payment_intent text NOT NULL,
    licence_id uuid NOT NULL,
    invoice_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT licence_payment_payment_intent_check CHECK ((payment_intent ~ '^pi_[A-Za-z0-9_]{1,250}$'::text))
);

ALTER TABLE ONLY public.licence_payment FORCE ROW LEVEL SECURITY;

CREATE TABLE public.llm_call (
    tenant_id uuid NOT NULL,
    id bigint NOT NULL,
    task text NOT NULL,
    model text NOT NULL,
    route text NOT NULL,
    region text NOT NULL,
    prompt_version text NOT NULL,
    in_tok integer DEFAULT 0 NOT NULL,
    out_tok integer DEFAULT 0 NOT NULL,
    cached_tok integer DEFAULT 0 NOT NULL,
    latency_ms integer DEFAULT 0 NOT NULL,
    replayed boolean DEFAULT false NOT NULL,
    req_hash text NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    cache_write_tok integer DEFAULT 0 NOT NULL,
    cost_usd numeric(12,8),
    error text
);

ALTER TABLE ONLY public.llm_call FORCE ROW LEVEL SECURITY;

ALTER TABLE public.llm_call ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.llm_call_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.mail_event (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    message_id uuid,
    kind text NOT NULL,
    provider text NOT NULL,
    provider_ref text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT mail_event_kind_check CHECK ((kind = ANY (ARRAY['bounce_permanent'::text, 'bounce_transient'::text, 'complaint'::text, 'delivery'::text]))),
    CONSTRAINT mail_event_provider_check CHECK ((provider ~ '^[a-z0-9-]{1,32}$'::text)),
    CONSTRAINT mail_event_provider_ref_check CHECK ((provider_ref ~ '^[A-Za-z0-9._:@<>+-]{1,200}$'::text))
);

ALTER TABLE ONLY public.mail_event FORCE ROW LEVEL SECURITY;

CREATE TABLE public.mail_policy (
    tenant_id uuid NOT NULL,
    doi_timing text DEFAULT 'on_sync'::text NOT NULL,
    doi_reminder_days integer DEFAULT 3 NOT NULL,
    doi_expiry_days integer DEFAULT 14 NOT NULL,
    notice_mail boolean DEFAULT false NOT NULL,
    privacy_url text,
    contact_email text,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT mail_policy_contact_email_check CHECK (((contact_email ~ '^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$'::text) AND (length(contact_email) <= 254))),
    CONSTRAINT mail_policy_doi_expiry_days_check CHECK (((doi_expiry_days >= 1) AND (doi_expiry_days <= 30))),
    CONSTRAINT mail_policy_doi_reminder_days_check CHECK (((doi_reminder_days >= 0) AND (doi_reminder_days <= 13))),
    CONSTRAINT mail_policy_doi_timing_check CHECK ((doi_timing = ANY (ARRAY['on_sync'::text, 'day_end'::text]))),
    CONSTRAINT mail_policy_privacy_url_check CHECK (((privacy_url ~ '^https://[^\s<>"]+$'::text) AND (length(privacy_url) <= 500)))
);

ALTER TABLE ONLY public.mail_policy FORCE ROW LEVEL SECURITY;

CREATE TABLE public.mail_ref (
    tenant_id uuid NOT NULL,
    message_id uuid NOT NULL,
    lead_id uuid NOT NULL,
    consent_id uuid,
    kind text NOT NULL,
    language text,
    recipient_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.mail_ref FORCE ROW LEVEL SECURITY;

CREATE TABLE public.match_decision (
    tenant_id uuid NOT NULL,
    id bigint NOT NULL,
    lead_id uuid NOT NULL,
    source text NOT NULL,
    role text NOT NULL,
    integration_key text,
    candidate jsonb,
    score numeric(4,3),
    band text,
    contributions jsonb,
    decided_by text NOT NULL,
    decision text NOT NULL,
    reason text,
    review_item_id uuid,
    actor text,
    basis text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT match_decision_band_check CHECK ((band = ANY (ARRAY['auto'::text, 'review'::text, 'new'::text]))),
    CONSTRAINT match_decision_decided_by_check CHECK ((decided_by = ANY (ARRAY['auto'::text, 'human'::text]))),
    CONSTRAINT match_decision_decision_check CHECK ((decision = ANY (ARRAY['link'::text, 'create'::text, 'merge'::text, 'reject'::text]))),
    CONSTRAINT match_decision_role_check CHECK ((role = ANY (ARRAY['person'::text, 'organization'::text]))),
    CONSTRAINT match_decision_source_check CHECK ((source = ANY (ARRAY['local'::text, 'crm'::text])))
);

ALTER TABLE ONLY public.match_decision FORCE ROW LEVEL SECURITY;

ALTER TABLE public.match_decision ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.match_decision_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.match_key (
    tenant_id uuid NOT NULL,
    key text NOT NULL,
    entity text NOT NULL,
    entity_id uuid NOT NULL,
    CONSTRAINT match_key_entity_check CHECK ((entity = ANY (ARRAY['contact'::text, 'organization'::text])))
);

ALTER TABLE ONLY public.match_key FORCE ROW LEVEL SECURITY;

CREATE TABLE public.member_offboarding (
    tenant_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role text NOT NULL,
    event_scopes uuid[],
    removed_at timestamp with time zone DEFAULT now() NOT NULL,
    grace_until timestamp with time zone NOT NULL
);

ALTER TABLE ONLY public.member_offboarding FORCE ROW LEVEL SECURITY;

CREATE TABLE public.member_photo (
    tenant_id uuid NOT NULL,
    user_id uuid NOT NULL,
    sha256 text NOT NULL,
    bytes bytea NOT NULL,
    size integer NOT NULL,
    width integer NOT NULL,
    height integer NOT NULL,
    source text NOT NULL,
    source_ref text,
    set_by uuid NOT NULL,
    consent_confirmed_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT member_photo_check CHECK (((source = 'self'::text) OR (consent_confirmed_at IS NOT NULL))),
    CONSTRAINT member_photo_check1 CHECK (((source = 'import'::text) = (source_ref IS NOT NULL))),
    CONSTRAINT member_photo_height_check CHECK (((height >= 64) AND (height <= 256))),
    CONSTRAINT member_photo_sha256_check CHECK ((sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT member_photo_size_check CHECK (((size >= 1) AND (size <= 131072))),
    CONSTRAINT member_photo_source_check CHECK ((source = ANY (ARRAY['self'::text, 'admin'::text, 'import'::text]))),
    CONSTRAINT member_photo_source_ref_check CHECK ((length(source_ref) <= 64)),
    CONSTRAINT member_photo_width_check CHECK (((width >= 64) AND (width <= 256)))
);

ALTER TABLE ONLY public.member_photo FORCE ROW LEVEL SECURITY;

CREATE TABLE public.membership (
    tenant_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role text NOT NULL,
    event_scopes uuid[],
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    access_until timestamp with time zone,
    pending_since timestamp with time zone,
    join_code_id uuid,
    phone text,
    teams_address text,
    teams_address_off boolean DEFAULT false NOT NULL,
    CONSTRAINT membership_phone_check CHECK (((phone IS NULL) OR (phone ~ '^\+[1-9][0-9]{6,14}$'::text))),
    CONSTRAINT membership_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'admin'::text, 'event_manager'::text, 'booth_staff'::text, 'expert'::text, 'reviewer'::text, 'viewer'::text]))),
    CONSTRAINT membership_teams_address_check CHECK (((teams_address IS NULL) OR (((length(teams_address) >= 3) AND (length(teams_address) <= 254)) AND (teams_address ~ '^[^\s@<>"(),;:\\]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'::text))))
);

ALTER TABLE ONLY public.membership FORCE ROW LEVEL SECURITY;

COMMENT ON COLUMN public.membership.phone IS 'US-248: the member''s own phone number (E.164) for Call / WhatsApp from colleagues'' phones; set by the member only';

COMMENT ON COLUMN public.membership.teams_address IS 'US-248 AC4: Teams address (e-mail / UPN) for Teams chat / call links and @mentions in Teams cards; null = the sign-in e-mail';

COMMENT ON COLUMN public.membership.teams_address_off IS 'US-248 AC4/AC5: true = this member has no Teams address (no Teams buttons on the phones, plain name in cards)';

CREATE TABLE public.oauth_state (
    tenant_id uuid NOT NULL,
    nonce_hash text NOT NULL,
    integration_id uuid NOT NULL,
    code_verifier bytea NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone
);

ALTER TABLE ONLY public.oauth_state FORCE ROW LEVEL SECURITY;

CREATE TABLE public.organization (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text,
    domain text,
    fields jsonb DEFAULT '{}'::jsonb NOT NULL,
    merged_into uuid,
    lease_until timestamp with time zone,
    lease_owner text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL
);

ALTER TABLE ONLY public.organization FORCE ROW LEVEL SECURITY;

CREATE TABLE public.outbox_event (
    tenant_id uuid NOT NULL,
    id bigint NOT NULL,
    type text NOT NULL,
    aggregate_id text NOT NULL,
    payload jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    dispatched_at timestamp with time zone,
    event_id uuid
);

ALTER TABLE ONLY public.outbox_event FORCE ROW LEVEL SECURITY;

ALTER TABLE public.outbox_event ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.outbox_event_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.owner_digest (
    tenant_id uuid NOT NULL,
    user_id uuid NOT NULL,
    day date NOT NULL,
    conversations integer NOT NULL,
    sent_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.owner_digest FORCE ROW LEVEL SECURITY;

CREATE TABLE public.person (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL,
    first_name text,
    last_name text,
    company text,
    emails text[] DEFAULT '{}'::text[] NOT NULL,
    phones text[] DEFAULT '{}'::text[] NOT NULL,
    badge_ids text[] DEFAULT '{}'::text[] NOT NULL,
    organization_id uuid,
    origin text DEFAULT 'live'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT person_origin_check CHECK ((origin = ANY (ARRAY['live'::text, 'backfill_0700'::text])))
);

ALTER TABLE ONLY public.person FORCE ROW LEVEL SECURITY;

CREATE TABLE public.person_key (
    tenant_id uuid NOT NULL,
    key text NOT NULL,
    kind text NOT NULL,
    person_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT person_key_key_check CHECK ((key ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT person_key_kind_check CHECK ((kind = ANY (ARRAY['email'::text, 'badge'::text])))
);

ALTER TABLE ONLY public.person_key FORCE ROW LEVEL SECURITY;

CREATE TABLE public.person_key_block (
    tenant_id uuid NOT NULL,
    key text NOT NULL,
    reason text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT person_key_block_key_check CHECK ((key ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT person_key_block_reason_check CHECK ((reason = 'names'::text))
);

ALTER TABLE ONLY public.person_key_block FORCE ROW LEVEL SECURITY;

CREATE TABLE public.person_merge (
    tenant_id uuid NOT NULL,
    id bigint NOT NULL,
    survivor uuid NOT NULL,
    absorbed uuid NOT NULL,
    bridging_lead uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    undone_at timestamp with time zone
);

ALTER TABLE ONLY public.person_merge FORCE ROW LEVEL SECURITY;

ALTER TABLE public.person_merge ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.person_merge_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.person_suggestion (
    tenant_id uuid NOT NULL,
    id bigint NOT NULL,
    lead_id uuid NOT NULL,
    person_id uuid NOT NULL,
    reason text NOT NULL,
    key_kind text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    CONSTRAINT person_suggestion_key_kind_check CHECK ((key_kind = ANY (ARRAY['email'::text, 'badge'::text]))),
    CONSTRAINT person_suggestion_reason_check CHECK ((reason = 'name_mismatch'::text))
);

ALTER TABLE ONLY public.person_suggestion FORCE ROW LEVEL SECURITY;

ALTER TABLE public.person_suggestion ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.person_suggestion_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.push_pref (
    tenant_id uuid NOT NULL,
    user_id uuid NOT NULL,
    kinds_off text[] DEFAULT '{}'::text[] NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT push_pref_kinds_off_check CHECK ((kinds_off <@ ARRAY['handover'::text, 'mention'::text, 'help'::text, 'key_account'::text]))
);

ALTER TABLE ONLY public.push_pref FORCE ROW LEVEL SECURITY;

CREATE TABLE public.push_send (
    tenant_id uuid NOT NULL,
    signal_id uuid NOT NULL,
    device_id text NOT NULL,
    status text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    provider text,
    provider_id text,
    last_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT push_send_last_error_check CHECK ((length(last_error) <= 300)),
    CONSTRAINT push_send_provider_check CHECK ((length(provider) <= 20)),
    CONSTRAINT push_send_provider_id_check CHECK ((length(provider_id) <= 200)),
    CONSTRAINT push_send_status_check CHECK ((status = ANY (ARRAY['sending'::text, 'retry'::text, 'sent'::text, 'invalid_token'::text, 'failed'::text])))
);

ALTER TABLE ONLY public.push_send FORCE ROW LEVEL SECURITY;

CREATE TABLE public.push_token (
    tenant_id uuid NOT NULL,
    device_id text NOT NULL,
    user_id uuid NOT NULL,
    session_id uuid,
    platform text NOT NULL,
    token text NOT NULL,
    app_version text,
    language text DEFAULT 'de'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT push_token_app_version_check CHECK ((length(app_version) <= 40)),
    CONSTRAINT push_token_device_id_check CHECK ((device_id ~ '^[A-Za-z0-9_-]{1,64}$'::text)),
    CONSTRAINT push_token_language_check CHECK ((language = ANY (ARRAY['de'::text, 'en'::text]))),
    CONSTRAINT push_token_platform_check CHECK ((platform = ANY (ARRAY['android'::text, 'ios'::text]))),
    CONSTRAINT push_token_token_check CHECK ((((length(token) >= 16) AND (length(token) <= 4096)) AND (token ~ '^[A-Za-z0-9_:.-]+$'::text)))
);

ALTER TABLE ONLY public.push_token FORCE ROW LEVEL SECURITY;

CREATE TABLE public.questionnaire (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone
);

ALTER TABLE ONLY public.questionnaire FORCE ROW LEVEL SECURITY;

CREATE TABLE public.questionnaire_version (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    questionnaire_id uuid NOT NULL,
    version integer NOT NULL,
    def jsonb NOT NULL,
    locked boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.questionnaire_version FORCE ROW LEVEL SECURITY;

CREATE TABLE public.retention_policy (
    tenant_id uuid NOT NULL,
    rules jsonb NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    pending_rules jsonb,
    pending_effective_at timestamp with time zone
);

ALTER TABLE ONLY public.retention_policy FORCE ROW LEVEL SECURITY;

CREATE TABLE public.review_item (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    type text NOT NULL,
    status text NOT NULL,
    subject_id uuid NOT NULL,
    event_id uuid NOT NULL,
    proposal jsonb NOT NULL,
    confidence numeric(4,3),
    created_by jsonb NOT NULL,
    decided_by text,
    decided_at timestamp with time zone,
    decision text,
    reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    CONSTRAINT review_item_status_check CHECK ((status = ANY (ARRAY['open'::text, 'approved'::text, 'merged'::text, 'rejected'::text, 'superseded'::text]))),
    CONSTRAINT review_item_type_check CHECK ((type = ANY (ARRAY['dedupe_local'::text, 'dedupe_crm'::text, 'crm_changed'::text])))
);

ALTER TABLE ONLY public.review_item FORCE ROW LEVEL SECURITY;

CREATE TABLE public.seat_assignment (
    tenant_id uuid NOT NULL,
    licence_id uuid NOT NULL,
    user_id uuid NOT NULL,
    assigned_by text NOT NULL,
    assigned_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.seat_assignment FORCE ROW LEVEL SECURITY;

CREATE TABLE public.seat_block (
    tenant_id uuid NOT NULL,
    licence_id uuid NOT NULL,
    user_id uuid NOT NULL,
    blocked_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.seat_block FORCE ROW LEVEL SECURITY;

CREATE TABLE public.sending_domain (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    domain text NOT NULL,
    from_local text DEFAULT 'messe'::text NOT NULL,
    dkim_selector text NOT NULL,
    dkim_public_key text NOT NULL,
    dkim_private_key bytea NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    last_check jsonb,
    checked_at timestamp with time zone,
    verified_at timestamp with time zone,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT sending_domain_dkim_selector_check CHECK ((dkim_selector ~ '^[a-z0-9-]{1,63}$'::text)),
    CONSTRAINT sending_domain_domain_check CHECK (((domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'::text) AND (length(domain) <= 253))),
    CONSTRAINT sending_domain_from_local_check CHECK ((from_local ~ '^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$'::text)),
    CONSTRAINT sending_domain_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'failed'::text])))
);

ALTER TABLE ONLY public.sending_domain FORCE ROW LEVEL SECURITY;

CREATE TABLE public.setup_notice (
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    kind text NOT NULL,
    detail jsonb DEFAULT '{}'::jsonb NOT NULL,
    recipients integer DEFAULT 0 NOT NULL,
    sent_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT setup_notice_kind_check CHECK ((kind = 'consent_text_missing'::text))
);

ALTER TABLE ONLY public.setup_notice FORCE ROW LEVEL SECURITY;

CREATE TABLE public.setup_state (
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    crm_skipped boolean DEFAULT false NOT NULL,
    test_lead_id uuid,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.setup_state FORCE ROW LEVEL SECURITY;

CREATE TABLE public.sign_in_link (
    id uuid NOT NULL,
    secret_hash text NOT NULL,
    email text NOT NULL,
    purpose text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    CONSTRAINT sign_in_link_purpose_check CHECK ((purpose = ANY (ARRAY['console'::text, 'app'::text])))
);

ALTER TABLE ONLY public.sign_in_link FORCE ROW LEVEL SECURITY;

CREATE TABLE public.stripe_event (
    tenant_id uuid NOT NULL,
    id text NOT NULL,
    type text NOT NULL,
    livemode boolean NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    outcome text NOT NULL,
    CONSTRAINT stripe_event_id_check CHECK ((id ~ '^evt_[A-Za-z0-9_]{1,250}$'::text))
);

ALTER TABLE ONLY public.stripe_event FORCE ROW LEVEL SECURITY;

CREATE TABLE public.suppression (
    tenant_id uuid NOT NULL,
    subject_hash text NOT NULL,
    reason text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT suppression_reason_check CHECK ((reason = ANY (ARRAY['erased'::text, 'unsubscribed'::text, 'bounced'::text, 'complained'::text, 'declined'::text]))),
    CONSTRAINT suppression_subject_hash_check CHECK ((subject_hash ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY public.suppression FORCE ROW LEVEL SECURITY;

CREATE TABLE public.sync_attempt (
    tenant_id uuid NOT NULL,
    id bigint NOT NULL,
    lead_id uuid NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    outcome text NOT NULL,
    message text NOT NULL,
    trace_id text,
    CONSTRAINT sync_attempt_outcome_check CHECK ((outcome = ANY (ARRAY['ok'::text, 'error'::text, 'info'::text])))
);

ALTER TABLE ONLY public.sync_attempt FORCE ROW LEVEL SECURITY;

ALTER TABLE public.sync_attempt ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.sync_attempt_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.sync_latency (
    tenant_id uuid NOT NULL,
    lead_id uuid NOT NULL,
    ready_at timestamp with time zone NOT NULL,
    synced_at timestamp with time zone,
    integration_key text,
    crm_ms integer,
    rate_limited_ms integer,
    calls integer,
    attempts integer
);

ALTER TABLE ONLY public.sync_latency FORCE ROW LEVEL SECURITY;

CREATE TABLE public.sync_mutation (
    tenant_id uuid NOT NULL,
    mutation_id uuid NOT NULL,
    device_id text NOT NULL,
    lead_id uuid NOT NULL,
    result jsonb NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL,
    entity text DEFAULT 'lead'::text NOT NULL,
    CONSTRAINT sync_mutation_entity_check CHECK ((entity = ANY (ARRAY['lead'::text, 'note_entry'::text, 'handover'::text, 'help_request'::text, 'help_answer'::text])))
);

ALTER TABLE ONLY public.sync_mutation FORCE ROW LEVEL SECURITY;

CREATE TABLE public.teams_channel (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid,
    name text NOT NULL,
    url_sealed bytea NOT NULL,
    url_tail text NOT NULL,
    card_types text[] DEFAULT '{top_lead,help,handover,key_account,digest}'::text[] NOT NULL,
    language text DEFAULT 'de'::text NOT NULL,
    mentions boolean DEFAULT true NOT NULL,
    digest_time time without time zone DEFAULT '18:00:00'::time without time zone NOT NULL,
    status text DEFAULT 'working'::text NOT NULL,
    broken_code text,
    broken_at timestamp with time zone,
    consecutive_failures integer DEFAULT 0 NOT NULL,
    last_success_at timestamp with time zone,
    last_failure_at timestamp with time zone,
    last_error text,
    warn_mail_at timestamp with time zone,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    retry_after_until timestamp with time zone,
    last_test_at timestamp with time zone,
    hide_captured_by boolean DEFAULT false NOT NULL,
    flow_owner text,
    flow_owner_user_id uuid,
    confirmed_at timestamp with time zone,
    dropped integer DEFAULT 0 NOT NULL,
    warn_pending text[] DEFAULT '{}'::text[] NOT NULL,
    CONSTRAINT teams_channel_broken_code_check CHECK ((broken_code ~ '^[a-z0-9_]{1,40}$'::text)),
    CONSTRAINT teams_channel_card_types_check CHECK ((card_types <@ ARRAY['top_lead'::text, 'help'::text, 'handover'::text, 'key_account'::text, 'digest'::text])),
    CONSTRAINT teams_channel_created_by_check CHECK ((length(created_by) <= 200)),
    CONSTRAINT teams_channel_flow_owner_check CHECK (((flow_owner IS NULL) OR ((length(flow_owner) >= 1) AND (length(flow_owner) <= 200)))),
    CONSTRAINT teams_channel_language_check CHECK ((language = ANY (ARRAY['de'::text, 'en'::text]))),
    CONSTRAINT teams_channel_last_error_check CHECK ((length(last_error) <= 120)),
    CONSTRAINT teams_channel_name_check CHECK (((length(name) >= 1) AND (length(name) <= 80))),
    CONSTRAINT teams_channel_status_check CHECK ((status = ANY (ARRAY['working'::text, 'broken'::text]))),
    CONSTRAINT teams_channel_url_tail_check CHECK (((length(url_tail) >= 1) AND (length(url_tail) <= 6))),
    CONSTRAINT teams_channel_warn_pending_check CHECK ((cardinality(warn_pending) <= 200))
);

ALTER TABLE ONLY public.teams_channel FORCE ROW LEVEL SECURITY;

CREATE TABLE public.teams_post (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    channel_id uuid NOT NULL,
    seq bigint NOT NULL,
    kind text NOT NULL,
    signal_id uuid,
    event_id uuid,
    day date,
    dedupe_key text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    lease_until timestamp with time zone,
    http_status integer,
    last_error text,
    merged_into uuid,
    bytes integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    sent_at timestamp with time zone,
    CONSTRAINT teams_post_dedupe_key_check CHECK ((dedupe_key ~ '^[A-Za-z0-9._:-]{1,200}$'::text)),
    CONSTRAINT teams_post_kind_check CHECK ((kind = ANY (ARRAY['top_lead'::text, 'help'::text, 'handover'::text, 'key_account'::text, 'digest'::text, 'test'::text]))),
    CONSTRAINT teams_post_last_error_check CHECK ((length(last_error) <= 120)),
    CONSTRAINT teams_post_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'sending'::text, 'retrying'::text, 'sent'::text, 'merged'::text, 'skipped'::text, 'dead'::text])))
);

ALTER TABLE ONLY public.teams_post FORCE ROW LEVEL SECURITY;

ALTER TABLE public.teams_post ALTER COLUMN seq ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.teams_post_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.tenant (
    id uuid NOT NULL,
    name text NOT NULL,
    residency text DEFAULT 'eu'::text NOT NULL,
    plan_id text,
    settings jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    llm_non_eu_opt_in boolean DEFAULT false NOT NULL,
    llm_budget_usd_month numeric(10,2) DEFAULT 50 NOT NULL,
    CONSTRAINT tenant_name_check CHECK (((length(name) >= 1) AND (length(name) <= 200))),
    CONSTRAINT tenant_residency_check CHECK ((residency = ANY (ARRAY['eu'::text, 'sovereign'::text])))
);

ALTER TABLE ONLY public.tenant FORCE ROW LEVEL SECURITY;

CREATE TABLE public.tenant_key (
    tenant_id uuid NOT NULL,
    kms_key_id text NOT NULL,
    wrapped_dek bytea NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.tenant_key FORCE ROW LEVEL SECURITY;

CREATE TABLE public.tenant_secret (
    tenant_id uuid NOT NULL,
    name text NOT NULL,
    ciphertext bytea NOT NULL,
    nonce bytea NOT NULL,
    allowed_host text NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tenant_secret_allowed_host_check CHECK ((allowed_host ~ '^[a-z0-9.-]{1,253}$'::text)),
    CONSTRAINT tenant_secret_name_check CHECK ((name ~ '^[a-z0-9_-]{1,64}$'::text))
);

ALTER TABLE ONLY public.tenant_secret FORCE ROW LEVEL SECURITY;

CREATE TABLE public.usage_event (
    tenant_id uuid NOT NULL,
    id bigint NOT NULL,
    meter text NOT NULL,
    quantity integer DEFAULT 1 NOT NULL,
    event_id uuid,
    source_id text NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT usage_event_meter_check CHECK ((meter = ANY (ARRAY['lead.captured'::text, 'crm.push'::text, 'crm.trial'::text, 'email.sent'::text]))),
    CONSTRAINT usage_event_quantity_check CHECK ((quantity > 0)),
    CONSTRAINT usage_event_source_id_check CHECK ((source_id ~ '^[A-Za-z0-9:._-]{1,200}$'::text))
);

ALTER TABLE ONLY public.usage_event FORCE ROW LEVEL SECURITY;

ALTER TABLE public.usage_event ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.usage_event_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.user_mfa (
    issuer text NOT NULL,
    subject text NOT NULL,
    totp_sealed text NOT NULL,
    confirmed_at timestamp with time zone,
    last_step bigint,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    failed_count integer DEFAULT 0 NOT NULL,
    locked_until timestamp with time zone,
    recovery_hashes text[] DEFAULT '{}'::text[] NOT NULL
);

ALTER TABLE ONLY public.user_mfa FORCE ROW LEVEL SECURITY;

CREATE TABLE public.webhook_attempt (
    tenant_id uuid NOT NULL,
    id bigint NOT NULL,
    delivery_id uuid NOT NULL,
    attempt integer NOT NULL,
    at timestamp with time zone NOT NULL,
    status_code integer,
    error text,
    latency_ms integer NOT NULL,
    CONSTRAINT webhook_attempt_error_check CHECK ((length(error) <= 300))
);

ALTER TABLE ONLY public.webhook_attempt FORCE ROW LEVEL SECURITY;

ALTER TABLE public.webhook_attempt ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.webhook_attempt_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.webhook_delivery (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    subscription_id uuid NOT NULL,
    outbox_id bigint NOT NULL,
    event_id uuid NOT NULL,
    event_type text NOT NULL,
    seq bigint NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    first_attempt_at timestamp with time zone,
    last_attempt_at timestamp with time zone,
    last_status_code integer,
    last_error text,
    lease_token uuid,
    lease_until timestamp with time zone,
    delivered_at timestamp with time zone,
    redelivery_of uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT webhook_delivery_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'delivering'::text, 'retrying'::text, 'succeeded'::text, 'dead'::text])))
);

ALTER TABLE ONLY public.webhook_delivery FORCE ROW LEVEL SECURITY;

ALTER TABLE public.webhook_delivery ALTER COLUMN seq ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.webhook_delivery_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.webhook_secret (
    tenant_id uuid NOT NULL,
    id bigint NOT NULL,
    subscription_id uuid NOT NULL,
    secret bytea NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.webhook_secret FORCE ROW LEVEL SECURITY;

ALTER TABLE public.webhook_secret ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.webhook_secret_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.webhook_subscription (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    url text NOT NULL,
    event_types text[] NOT NULL,
    event_ids uuid[],
    description text,
    ordering text DEFAULT 'none'::text NOT NULL,
    status text DEFAULT 'unverified'::text NOT NULL,
    disabled_reason text,
    secret bytea NOT NULL,
    consecutive_dead integer DEFAULT 0 NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    verified_at timestamp with time zone,
    verified_url text,
    CONSTRAINT webhook_subscription_description_check CHECK ((length(description) <= 500)),
    CONSTRAINT webhook_subscription_event_types_check CHECK (((cardinality(event_types) >= 1) AND (cardinality(event_types) <= 16))),
    CONSTRAINT webhook_subscription_ordering_check CHECK ((ordering = ANY (ARRAY['none'::text, 'per_subscription'::text]))),
    CONSTRAINT webhook_subscription_status_check CHECK ((status = ANY (ARRAY['unverified'::text, 'active'::text, 'disabled'::text]))),
    CONSTRAINT webhook_subscription_url_check CHECK (((length(url) >= 1) AND (length(url) <= 2000)))
);

ALTER TABLE ONLY public.webhook_subscription FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY public.account_owner
    ADD CONSTRAINT account_owner_pkey PRIMARY KEY (tenant_id, event_id, crm_key, owner_ref);

ALTER TABLE ONLY public.analytics_setting
    ADD CONSTRAINT analytics_setting_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY public.api_export
    ADD CONSTRAINT api_export_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.api_idempotency
    ADD CONSTRAINT api_idempotency_pkey PRIMARY KEY (tenant_id, principal, operation, idem_key);

ALTER TABLE ONLY public.api_key
    ADD CONSTRAINT api_key_id_key UNIQUE (id);

ALTER TABLE ONLY public.api_key
    ADD CONSTRAINT api_key_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.app_user
    ADD CONSTRAINT app_user_issuer_subject_key UNIQUE (issuer, subject);

ALTER TABLE ONLY public.app_user
    ADD CONSTRAINT app_user_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.audit_head
    ADD CONSTRAINT audit_head_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_pkey PRIMARY KEY (tenant_id, seq);

ALTER TABLE ONLY public.auth_session
    ADD CONSTRAINT auth_session_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.badge_provider_config
    ADD CONSTRAINT badge_provider_config_pkey PRIMARY KEY (tenant_id, event_id);

ALTER TABLE ONLY public.badge_scan
    ADD CONSTRAINT badge_scan_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.badge_scan
    ADD CONSTRAINT badge_scan_tenant_id_lead_id_key UNIQUE (tenant_id, lead_id);

ALTER TABLE ONLY public.badge_source
    ADD CONSTRAINT badge_source_pkey PRIMARY KEY (tenant_id, event_id);

ALTER TABLE ONLY public.billing_account
    ADD CONSTRAINT billing_account_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY public.billing_alert
    ADD CONSTRAINT billing_alert_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.billing_invoice
    ADD CONSTRAINT billing_invoice_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.booth_signal_delivery
    ADD CONSTRAINT booth_signal_delivery_pkey PRIMARY KEY (tenant_id, signal_id, channel);

ALTER TABLE ONLY public.booth_signal_open_count
    ADD CONSTRAINT booth_signal_open_count_pkey PRIMARY KEY (tenant_id, event_id, kind, day);

ALTER TABLE ONLY public.booth_signal
    ADD CONSTRAINT booth_signal_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.booth_signal
    ADD CONSTRAINT booth_signal_tenant_id_dedupe_key_key UNIQUE (tenant_id, dedupe_key);

ALTER TABLE ONLY public.brand_asset
    ADD CONSTRAINT brand_asset_pkey PRIMARY KEY (tenant_id, sha256);

ALTER TABLE ONLY public.brand_logo
    ADD CONSTRAINT brand_logo_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.brand_setting
    ADD CONSTRAINT brand_setting_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY public.conflict_log
    ADD CONSTRAINT conflict_log_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.consent_history
    ADD CONSTRAINT consent_history_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.consent_notice
    ADD CONSTRAINT consent_notice_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.consent_notice
    ADD CONSTRAINT consent_notice_tenant_id_purpose_language_version_key UNIQUE (tenant_id, purpose, language, version);

ALTER TABLE ONLY public.consent_record
    ADD CONSTRAINT consent_record_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.consent_record
    ADD CONSTRAINT consent_record_tenant_id_lead_id_purpose_key UNIQUE (tenant_id, lead_id, purpose);

ALTER TABLE ONLY public.contact
    ADD CONSTRAINT contact_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.crm_consent_update
    ADD CONSTRAINT crm_consent_update_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.crm_entity_link
    ADD CONSTRAINT crm_entity_link_pkey PRIMARY KEY (tenant_id, integration_key, entity, entity_id);

ALTER TABLE ONLY public.crm_erasure
    ADD CONSTRAINT crm_erasure_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.crm_erasure
    ADD CONSTRAINT crm_erasure_tenant_id_integration_key_remote_object_remote__key UNIQUE (tenant_id, integration_key, remote_object, remote_id);

ALTER TABLE ONLY public.crm_health
    ADD CONSTRAINT crm_health_pkey PRIMARY KEY (tenant_id, integration_key);

ALTER TABLE ONLY public.crm_incident
    ADD CONSTRAINT crm_incident_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.crm_link
    ADD CONSTRAINT crm_link_pkey PRIMARY KEY (tenant_id, integration, idem_key);

ALTER TABLE ONLY public.crm_mapping
    ADD CONSTRAINT crm_mapping_pkey PRIMARY KEY (tenant_id, integration_id, version);

ALTER TABLE ONLY public.crm_rate_limit
    ADD CONSTRAINT crm_rate_limit_pkey PRIMARY KEY (tenant_id, integration_key, bucket);

ALTER TABLE ONLY public.crm_schema_cache
    ADD CONSTRAINT crm_schema_cache_pkey PRIMARY KEY (tenant_id, integration_id);

ALTER TABLE ONLY public.crm_written
    ADD CONSTRAINT crm_written_pkey PRIMARY KEY (tenant_id, integration_key, remote_object, remote_id, target);

ALTER TABLE ONLY public.device_activity
    ADD CONSTRAINT device_activity_pkey PRIMARY KEY (tenant_id, event_id, day, device_id);

ALTER TABLE ONLY public.device
    ADD CONSTRAINT device_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.dsar_request
    ADD CONSTRAINT dsar_request_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.email_asset
    ADD CONSTRAINT email_asset_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.email_message
    ADD CONSTRAINT email_message_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.email_message
    ADD CONSTRAINT email_message_tenant_id_lead_id_idempotency_key_key UNIQUE (tenant_id, lead_id, idempotency_key);

ALTER TABLE ONLY public.email_template
    ADD CONSTRAINT email_template_pkey PRIMARY KEY (tenant_id, event_id);

ALTER TABLE ONLY public.event_cost
    ADD CONSTRAINT event_cost_pkey PRIMARY KEY (tenant_id, event_id);

ALTER TABLE ONLY public.event
    ADD CONSTRAINT event_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.event
    ADD CONSTRAINT event_tenant_id_slug_key UNIQUE (tenant_id, slug);

ALTER TABLE ONLY public.extraction_run
    ADD CONSTRAINT extraction_run_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.followup_draft
    ADD CONSTRAINT followup_draft_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.followup_draft_quota
    ADD CONSTRAINT followup_draft_quota_pkey PRIMARY KEY (tenant_id, lead_id, day);

ALTER TABLE ONLY public.help_request
    ADD CONSTRAINT help_request_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.import_job
    ADD CONSTRAINT import_job_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.import_mapping
    ADD CONSTRAINT import_mapping_pkey PRIMARY KEY (tenant_id, organiser_key);

ALTER TABLE ONLY public.import_part
    ADD CONSTRAINT import_part_pkey PRIMARY KEY (tenant_id, job_id, n);

ALTER TABLE ONLY public.import_row
    ADD CONSTRAINT import_row_pkey PRIMARY KEY (tenant_id, job_id, n);

ALTER TABLE ONLY public.integration
    ADD CONSTRAINT integration_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.invite
    ADD CONSTRAINT invite_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.join_code
    ADD CONSTRAINT join_code_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.key_account_rule
    ADD CONSTRAINT key_account_rule_pkey PRIMARY KEY (tenant_id, event_id);

ALTER TABLE ONLY public.lead_account
    ADD CONSTRAINT lead_account_pkey PRIMARY KEY (tenant_id, lead_id);

ALTER TABLE ONLY public.lead_entity
    ADD CONSTRAINT lead_entity_pkey PRIMARY KEY (tenant_id, lead_id);

ALTER TABLE ONLY public.lead
    ADD CONSTRAINT lead_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.lead_sync
    ADD CONSTRAINT lead_sync_pkey PRIMARY KEY (tenant_id, lead_id, target);

ALTER TABLE ONLY public.lead_task
    ADD CONSTRAINT lead_task_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.licence_payment
    ADD CONSTRAINT licence_payment_pkey PRIMARY KEY (tenant_id, payment_intent);

ALTER TABLE ONLY public.licence
    ADD CONSTRAINT licence_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.llm_call
    ADD CONSTRAINT llm_call_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.mail_event
    ADD CONSTRAINT mail_event_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.mail_event
    ADD CONSTRAINT mail_event_tenant_id_provider_provider_ref_kind_key UNIQUE (tenant_id, provider, provider_ref, kind);

ALTER TABLE ONLY public.mail_policy
    ADD CONSTRAINT mail_policy_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY public.mail_ref
    ADD CONSTRAINT mail_ref_pkey PRIMARY KEY (tenant_id, message_id);

ALTER TABLE ONLY public.match_decision
    ADD CONSTRAINT match_decision_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.match_key
    ADD CONSTRAINT match_key_pkey PRIMARY KEY (tenant_id, key, entity, entity_id);

ALTER TABLE ONLY public.member_offboarding
    ADD CONSTRAINT member_offboarding_pkey PRIMARY KEY (tenant_id, user_id);

ALTER TABLE ONLY public.member_photo
    ADD CONSTRAINT member_photo_pkey PRIMARY KEY (tenant_id, user_id);

ALTER TABLE ONLY public.membership
    ADD CONSTRAINT membership_pkey PRIMARY KEY (tenant_id, user_id);

ALTER TABLE ONLY public.note_entry
    ADD CONSTRAINT note_entry_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.oauth_state
    ADD CONSTRAINT oauth_state_pkey PRIMARY KEY (tenant_id, nonce_hash);

ALTER TABLE ONLY public.organization
    ADD CONSTRAINT organization_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.outbox_event
    ADD CONSTRAINT outbox_event_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.owner_digest
    ADD CONSTRAINT owner_digest_pkey PRIMARY KEY (tenant_id, user_id, day);

ALTER TABLE ONLY public.person_key_block
    ADD CONSTRAINT person_key_block_pkey PRIMARY KEY (tenant_id, key);

ALTER TABLE ONLY public.person_key
    ADD CONSTRAINT person_key_pkey PRIMARY KEY (tenant_id, key);

ALTER TABLE ONLY public.person_merge
    ADD CONSTRAINT person_merge_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.person
    ADD CONSTRAINT person_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.person_suggestion
    ADD CONSTRAINT person_suggestion_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.person_suggestion
    ADD CONSTRAINT person_suggestion_tenant_id_lead_id_person_id_key UNIQUE (tenant_id, lead_id, person_id);

ALTER TABLE ONLY public.push_pref
    ADD CONSTRAINT push_pref_pkey PRIMARY KEY (tenant_id, user_id);

ALTER TABLE ONLY public.push_send
    ADD CONSTRAINT push_send_pkey PRIMARY KEY (tenant_id, signal_id, device_id);

ALTER TABLE ONLY public.push_token
    ADD CONSTRAINT push_token_pkey PRIMARY KEY (tenant_id, device_id);

ALTER TABLE ONLY public.questionnaire
    ADD CONSTRAINT questionnaire_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.questionnaire_version
    ADD CONSTRAINT questionnaire_version_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.questionnaire_version
    ADD CONSTRAINT questionnaire_version_tenant_id_questionnaire_id_version_key UNIQUE (tenant_id, questionnaire_id, version);

ALTER TABLE ONLY public.retention_policy
    ADD CONSTRAINT retention_policy_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY public.review_item
    ADD CONSTRAINT review_item_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.routing_rule
    ADD CONSTRAINT routing_rule_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.seat_assignment
    ADD CONSTRAINT seat_assignment_pkey PRIMARY KEY (tenant_id, licence_id, user_id);

ALTER TABLE ONLY public.seat_block
    ADD CONSTRAINT seat_block_pkey PRIMARY KEY (tenant_id, licence_id, user_id);

ALTER TABLE ONLY public.sending_domain
    ADD CONSTRAINT sending_domain_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.setup_notice
    ADD CONSTRAINT setup_notice_pkey PRIMARY KEY (tenant_id, event_id, kind);

ALTER TABLE ONLY public.setup_state
    ADD CONSTRAINT setup_state_pkey PRIMARY KEY (tenant_id, event_id);

ALTER TABLE ONLY public.sign_in_link
    ADD CONSTRAINT sign_in_link_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.stripe_event
    ADD CONSTRAINT stripe_event_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.suppression
    ADD CONSTRAINT suppression_pkey PRIMARY KEY (tenant_id, subject_hash, reason);

ALTER TABLE ONLY public.sync_attempt
    ADD CONSTRAINT sync_attempt_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.sync_latency
    ADD CONSTRAINT sync_latency_pkey PRIMARY KEY (tenant_id, lead_id);

ALTER TABLE ONLY public.sync_mutation
    ADD CONSTRAINT sync_mutation_pkey PRIMARY KEY (tenant_id, mutation_id);

ALTER TABLE ONLY public.teams_channel
    ADD CONSTRAINT teams_channel_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.teams_post
    ADD CONSTRAINT teams_post_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.teams_post
    ADD CONSTRAINT teams_post_tenant_id_channel_id_dedupe_key_key UNIQUE (tenant_id, channel_id, dedupe_key);

ALTER TABLE ONLY public.tenant_key
    ADD CONSTRAINT tenant_key_pkey PRIMARY KEY (tenant_id);

ALTER TABLE ONLY public.tenant
    ADD CONSTRAINT tenant_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.tenant_secret
    ADD CONSTRAINT tenant_secret_pkey PRIMARY KEY (tenant_id, name);

ALTER TABLE ONLY public.usage_event
    ADD CONSTRAINT usage_event_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.usage_event
    ADD CONSTRAINT usage_event_tenant_id_meter_source_id_key UNIQUE (tenant_id, meter, source_id);

ALTER TABLE ONLY public.user_mfa
    ADD CONSTRAINT user_mfa_pkey PRIMARY KEY (issuer, subject);

ALTER TABLE ONLY public.webhook_attempt
    ADD CONSTRAINT webhook_attempt_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.webhook_delivery
    ADD CONSTRAINT webhook_delivery_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.webhook_secret
    ADD CONSTRAINT webhook_secret_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.webhook_subscription
    ADD CONSTRAINT webhook_subscription_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY sync.consent_text_v
    ADD CONSTRAINT consent_text_v_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY sync.event_v
    ADD CONSTRAINT event_v_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY sync.help_request_v
    ADD CONSTRAINT help_request_v_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY sync.lead_v
    ADD CONSTRAINT lead_v_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY sync.note_entry_v
    ADD CONSTRAINT note_entry_v_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY sync.team_conversation_v
    ADD CONSTRAINT team_conversation_v_pkey PRIMARY KEY (tenant_id, id);

CREATE INDEX api_export_lead_ids ON public.api_export USING gin (lead_ids);

CREATE INDEX api_idempotency_expiry ON public.api_idempotency USING btree (tenant_id, expires_at);

CREATE INDEX audit_log_entity ON public.audit_log USING btree (tenant_id, entity, entity_id, seq DESC);

CREATE INDEX auth_session_identity ON public.auth_session USING btree (issuer, subject);

CREATE INDEX auth_session_tenant ON public.auth_session USING btree (bound_tenant, issuer, subject);

CREATE INDEX badge_scan_status ON public.badge_scan USING btree (tenant_id, event_id, status);

CREATE UNIQUE INDEX billing_alert_once ON public.billing_alert USING btree (tenant_id, kind, licence_id) WHERE (resolved_at IS NULL);

CREATE INDEX booth_signal_actor ON public.booth_signal USING btree (tenant_id, actor_user_id, kind, created_at DESC) WHERE (actor_user_id IS NOT NULL);

CREATE INDEX booth_signal_delivery_open ON public.booth_signal_delivery USING btree (tenant_id, next_attempt_at) WHERE (status = ANY (ARRAY['pending'::text, 'delivering'::text, 'retrying'::text]));

CREATE INDEX booth_signal_event ON public.booth_signal USING btree (tenant_id, event_id, created_at DESC);

CREATE INDEX booth_signal_lead ON public.booth_signal USING btree (tenant_id, lead_id) WHERE (lead_id IS NOT NULL);

CREATE INDEX booth_signal_source ON public.booth_signal USING btree (tenant_id, kind, source_id);

CREATE UNIQUE INDEX brand_logo_scope ON public.brand_logo USING btree (tenant_id, COALESCE(event_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE INDEX conflict_log_entity ON public.conflict_log USING btree (tenant_id, entity, entity_id);

CREATE INDEX consent_record_doi ON public.consent_record USING btree (tenant_id, doi_status, doi_due_at) WHERE (purpose = 'marketing_email'::text);

CREATE UNIQUE INDEX crm_incident_one_open ON public.crm_incident USING btree (tenant_id, integration_key) WHERE (closed_at IS NULL);

CREATE UNIQUE INDEX crm_mapping_one_active ON public.crm_mapping USING btree (tenant_id, integration_id) WHERE (status = 'active'::text);

CREATE INDEX crm_written_lead ON public.crm_written USING btree (tenant_id, lead_id);

CREATE INDEX email_message_created ON public.email_message USING btree (tenant_id, created_at);

CREATE INDEX email_message_kind ON public.email_message USING btree (tenant_id, kind, created_at);

CREATE INDEX email_message_recipient ON public.email_message USING btree (tenant_id, recipient_hash, created_at);

CREATE INDEX extraction_run_lead ON public.extraction_run USING btree (tenant_id, lead_id, at DESC);

CREATE INDEX followup_draft_lead ON public.followup_draft USING btree (tenant_id, lead_id, created_at DESC);

CREATE INDEX help_request_event ON public.help_request USING btree (tenant_id, event_id, created_at DESC);

CREATE INDEX import_job_event ON public.import_job USING btree (tenant_id, event_id, created_at DESC);

CREATE INDEX import_row_fingerprint ON public.import_row USING btree (tenant_id, fingerprint) WHERE (fingerprint IS NOT NULL);

CREATE INDEX import_row_lead ON public.import_row USING btree (tenant_id, lead_id) WHERE (lead_id IS NOT NULL);

CREATE UNIQUE INDEX integration_one_active ON public.integration USING btree (tenant_id) WHERE (status = 'active'::text);

CREATE INDEX invite_user ON public.invite USING btree (tenant_id, user_id);

CREATE INDEX join_code_event ON public.join_code USING btree (tenant_id, event_id, created_at DESC);

CREATE INDEX lead_account_event ON public.lead_account USING btree (tenant_id, event_id, account_ref) WHERE (status = 'matched'::text);

CREATE INDEX lead_entity_contact ON public.lead_entity USING btree (tenant_id, contact_id);

CREATE INDEX lead_event_captured ON public.lead USING btree (tenant_id, event_id, captured_at DESC);

CREATE INDEX lead_needs_owner ON public.lead USING btree (tenant_id, event_id) WHERE ((owner_source = 'unrouted'::text) AND (deleted_at IS NULL));

CREATE INDEX lead_person ON public.lead USING btree (tenant_id, person_id) WHERE (person_id IS NOT NULL);

CREATE INDEX lead_sync_incident ON public.lead_sync USING btree (tenant_id, incident_id) WHERE (incident_id IS NOT NULL);

CREATE INDEX lead_sync_paused ON public.lead_sync USING btree (tenant_id) WHERE (status = 'paused'::text);

CREATE INDEX lead_task_lead ON public.lead_task USING btree (tenant_id, lead_id);

CREATE UNIQUE INDEX licence_checkout ON public.licence USING btree (tenant_id, checkout_session_id) WHERE (checkout_session_id IS NOT NULL);

CREATE UNIQUE INDEX licence_one_active_pass ON public.licence USING btree (tenant_id, event_id) WHERE ((kind = 'event_pass'::text) AND (status = ANY (ARRAY['active'::text, 'past_due'::text])));

CREATE UNIQUE INDEX licence_one_pending_pass ON public.licence USING btree (tenant_id, event_id) WHERE ((kind = 'event_pass'::text) AND (status = 'pending'::text));

CREATE INDEX licence_subscription ON public.licence USING btree (tenant_id, stripe_subscription_id) WHERE (stripe_subscription_id IS NOT NULL);

CREATE INDEX llm_call_tenant_at ON public.llm_call USING btree (tenant_id, at);

CREATE INDEX match_decision_lead ON public.match_decision USING btree (tenant_id, lead_id, id DESC);

CREATE INDEX match_key_entity ON public.match_key USING btree (tenant_id, entity, entity_id);

CREATE INDEX note_entry_lead ON public.note_entry USING btree (tenant_id, lead_id, hlc);

CREATE UNIQUE INDEX outbox_event_event_id ON public.outbox_event USING btree (tenant_id, event_id) WHERE (event_id IS NOT NULL);

CREATE INDEX person_key_person ON public.person_key USING btree (tenant_id, person_id);

CREATE INDEX person_merge_bridge ON public.person_merge USING btree (tenant_id, bridging_lead) WHERE (undone_at IS NULL);

CREATE INDEX push_token_session ON public.push_token USING btree (session_id) WHERE (session_id IS NOT NULL);

CREATE UNIQUE INDEX push_token_token ON public.push_token USING btree (tenant_id, token);

CREATE INDEX push_token_user ON public.push_token USING btree (tenant_id, user_id);

CREATE UNIQUE INDEX review_item_open_subject ON public.review_item USING btree (tenant_id, type, subject_id) WHERE (status = 'open'::text);

CREATE INDEX review_item_queue ON public.review_item USING btree (tenant_id, status, created_at);

CREATE INDEX routing_rule_event ON public.routing_rule USING btree (tenant_id, event_id, kind, "position");

CREATE UNIQUE INDEX sending_domain_live ON public.sending_domain USING btree (tenant_id) WHERE (deleted_at IS NULL);

CREATE INDEX sign_in_link_email ON public.sign_in_link USING btree (email, created_at);

CREATE INDEX sync_attempt_lead ON public.sync_attempt USING btree (tenant_id, lead_id, id);

CREATE INDEX sync_mutation_lead ON public.sync_mutation USING btree (tenant_id, lead_id);

CREATE INDEX teams_channel_event ON public.teams_channel USING btree (tenant_id, event_id);

CREATE INDEX teams_post_open ON public.teams_post USING btree (tenant_id, channel_id, seq) WHERE (status = ANY (ARRAY['pending'::text, 'sending'::text, 'retrying'::text]));

CREATE INDEX teams_post_window ON public.teams_post USING btree (tenant_id, channel_id, sent_at) WHERE (status = 'sent'::text);

CREATE INDEX usage_event_meter ON public.usage_event USING btree (tenant_id, meter, occurred_at);

CREATE INDEX webhook_attempt_delivery ON public.webhook_attempt USING btree (tenant_id, delivery_id, id);

CREATE INDEX webhook_delivery_open ON public.webhook_delivery USING btree (tenant_id, subscription_id, seq) WHERE (status = ANY (ARRAY['pending'::text, 'delivering'::text, 'retrying'::text]));

CREATE INDEX webhook_delivery_stale ON public.webhook_delivery USING btree (tenant_id, next_attempt_at) WHERE (status = ANY (ARRAY['pending'::text, 'retrying'::text, 'delivering'::text]));

CREATE INDEX webhook_delivery_sub ON public.webhook_delivery USING btree (tenant_id, subscription_id, seq);

CREATE INDEX webhook_delivery_terminal ON public.webhook_delivery USING btree (tenant_id, created_at) WHERE (status = ANY (ARRAY['succeeded'::text, 'dead'::text]));

CREATE INDEX webhook_secret_sub ON public.webhook_secret USING btree (tenant_id, subscription_id, expires_at);

CREATE INDEX webhook_subscription_active ON public.webhook_subscription USING btree (tenant_id) WHERE ((status = 'active'::text) AND (deleted_at IS NULL));

CREATE INDEX help_request_v_bucket ON sync.help_request_v USING btree (tenant_id, event_id);

CREATE INDEX lead_v_bucket ON sync.lead_v USING btree (tenant_id, event_id, captured_by_principal);

CREATE INDEX note_entry_v_bucket ON sync.note_entry_v USING btree (tenant_id, event_id, conversation_principal);

CREATE INDEX team_conversation_v_bucket ON sync.team_conversation_v USING btree (tenant_id, event_id);

CREATE TRIGGER audit_log_append_only BEFORE DELETE OR UPDATE ON public.audit_log FOR EACH ROW EXECUTE FUNCTION public._lc_audit_immutable();

CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON public.audit_log FOR EACH STATEMENT EXECUTE FUNCTION public._lc_audit_immutable();

CREATE TRIGGER auth_session_push_token AFTER UPDATE OF revoked_at, upload_only ON public.auth_session FOR EACH ROW EXECUTE FUNCTION public._lc_push_token_session();

CREATE TRIGGER auth_session_upload_only_since BEFORE UPDATE OF upload_only ON public.auth_session FOR EACH ROW EXECUTE FUNCTION public._lc_session_upload_only_since();

CREATE TRIGGER badge_source_sync_projection AFTER INSERT OR DELETE OR UPDATE OF camera_default ON public.badge_source FOR EACH ROW EXECUTE FUNCTION sync._lc_badge_source_v();

CREATE TRIGGER brand_logo_sync_projection AFTER INSERT OR DELETE OR UPDATE ON public.brand_logo FOR EACH ROW EXECUTE FUNCTION sync._lc_branding_v();

CREATE TRIGGER brand_setting_sync_projection AFTER INSERT OR DELETE OR UPDATE ON public.brand_setting FOR EACH ROW EXECUTE FUNCTION sync._lc_branding_v();

CREATE TRIGGER consent_notice_sync_projection AFTER INSERT OR DELETE OR UPDATE ON public.consent_notice FOR EACH ROW EXECUTE FUNCTION sync._lc_consent_v();

CREATE TRIGGER consent_notice_sync_projection_truncate AFTER TRUNCATE ON public.consent_notice FOR EACH STATEMENT EXECUTE FUNCTION sync._lc_truncate_v();

CREATE TRIGGER device_push_token_wipe AFTER UPDATE OF wipe_requested_at ON public.device FOR EACH ROW EXECUTE FUNCTION public._lc_push_token_wipe();

CREATE TRIGGER device_wipe_sessions AFTER UPDATE OF wipe_requested_at ON public.device FOR EACH ROW EXECUTE FUNCTION public._lc_device_wipe_sessions();

CREATE TRIGGER email_message_ref AFTER INSERT ON public.email_message FOR EACH ROW EXECUTE FUNCTION public._lc_mail_ref();

CREATE TRIGGER event_questionnaire_def BEFORE INSERT OR UPDATE OF questionnaire_version_id ON public.event FOR EACH ROW EXECUTE FUNCTION public._lc_event_questionnaire_def();

CREATE TRIGGER event_sync_projection AFTER INSERT OR DELETE OR UPDATE ON public.event FOR EACH ROW EXECUTE FUNCTION sync._lc_event_v();

CREATE TRIGGER event_sync_projection_truncate AFTER TRUNCATE ON public.event FOR EACH STATEMENT EXECUTE FUNCTION sync._lc_truncate_v();

CREATE TRIGGER help_request_sync_projection AFTER INSERT OR DELETE OR UPDATE ON public.help_request FOR EACH ROW EXECUTE FUNCTION sync._lc_help_v();

CREATE TRIGGER lead_account_gone AFTER UPDATE OF erased_at, deleted_at ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_lead_account_gone();

CREATE TRIGGER lead_consent_records AFTER INSERT OR UPDATE OF consent ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_consent_records();

CREATE TRIGGER lead_crm_written_delete AFTER DELETE ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_crm_written_erase();

CREATE TRIGGER lead_crm_written_erase AFTER UPDATE OF erased_at ON public.lead FOR EACH ROW WHEN (((new.erased_at IS NOT NULL) AND (old.erased_at IS NULL))) EXECUTE FUNCTION public._lc_crm_written_erase();

CREATE TRIGGER lead_device_activity AFTER INSERT ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_device_activity();

CREATE TRIGGER lead_doi_release AFTER UPDATE OF contact ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_doi_release();

CREATE TRIGGER lead_draft_erase AFTER UPDATE OF erased_at ON public.lead FOR EACH ROW WHEN (((new.erased_at IS NOT NULL) AND (old.erased_at IS NULL))) EXECUTE FUNCTION public._lc_draft_erase();

CREATE TRIGGER lead_erase_conflicts BEFORE DELETE ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_conflict_log_erase();

CREATE TRIGGER lead_erased_guard BEFORE UPDATE ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_lead_erased_guard();

CREATE TRIGGER lead_help_unlink AFTER UPDATE OF erased_at ON public.lead FOR EACH ROW WHEN (((new.erased_at IS NOT NULL) AND (old.erased_at IS NULL))) EXECUTE FUNCTION public._lc_help_unlink();

CREATE TRIGGER lead_notice_mail AFTER INSERT OR UPDATE OF completed_at ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_notice_schedule();

CREATE TRIGGER lead_rev BEFORE INSERT OR UPDATE ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_rev();

CREATE TRIGGER lead_seat BEFORE INSERT ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_lead_seat();

CREATE TRIGGER lead_sync_projection AFTER INSERT OR DELETE OR UPDATE ON public.lead FOR EACH ROW EXECUTE FUNCTION sync._lc_lead_v();

CREATE TRIGGER lead_sync_projection_truncate AFTER TRUNCATE ON public.lead FOR EACH STATEMENT EXECUTE FUNCTION sync._lc_truncate_v();

CREATE TRIGGER lead_sync_rev BEFORE INSERT OR UPDATE ON public.lead_sync FOR EACH ROW EXECUTE FUNCTION public._lc_rev();

CREATE TRIGGER lead_sync_to_lead AFTER INSERT OR UPDATE ON public.lead_sync FOR EACH ROW EXECUTE FUNCTION public._lc_lead_crm_status();

CREATE TRIGGER lead_sync_usage AFTER INSERT OR UPDATE OF status ON public.lead_sync FOR EACH ROW EXECUTE FUNCTION public._lc_usage_crm_push();

CREATE CONSTRAINT TRIGGER lead_sync_webhooks AFTER INSERT OR UPDATE OF status, attempts ON public.lead_sync DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public._lc_lead_sync_webhooks();

CREATE TRIGGER lead_usage AFTER INSERT OR UPDATE OF completed_at ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_usage_lead();

CREATE CONSTRAINT TRIGGER lead_webhooks AFTER INSERT OR UPDATE OF completed_at, status ON public.lead DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public._lc_lead_webhooks();

CREATE TRIGGER lead_wp1_intention BEFORE INSERT OR UPDATE OF answers, event_id ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_lead_intention();

CREATE TRIGGER lead_wp1_legacy_note AFTER INSERT OR UPDATE OF notes, erased_at ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_lead_legacy_note();

CREATE TRIGGER lead_wp1_notes_final BEFORE UPDATE OF notes ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_lead_notes_final();

CREATE TRIGGER lead_wp1_owner BEFORE INSERT ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_lead_owner();

CREATE TRIGGER lead_wp1_person BEFORE INSERT OR UPDATE OF contact, raw_qr, source, tenant_id, event_id, deleted_at, erased_at ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_lead_person();

CREATE TRIGGER lead_wp1_person_after AFTER INSERT OR DELETE OR UPDATE OF person_id, contact, raw_qr, source, tenant_id, event_id, deleted_at, erased_at ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_lead_person_after();

CREATE TRIGGER lead_wp6_owner_crm AFTER UPDATE OF owner_user_id ON public.lead FOR EACH ROW WHEN ((new.owner_user_id IS DISTINCT FROM old.owner_user_id)) EXECUTE FUNCTION public._lc_owner_crm_push();

CREATE TRIGGER lead_wp6_owner_crm_pending AFTER UPDATE OF owner_user_id ON public.lead FOR EACH ROW WHEN ((new.owner_user_id IS DISTINCT FROM old.owner_user_id)) EXECUTE FUNCTION public._lc_owner_crm_pending();

CREATE TRIGGER lead_wp6_routing BEFORE INSERT OR UPDATE OF contact, event_id ON public.lead FOR EACH ROW EXECUTE FUNCTION public._lc_lead_routing();

CREATE TRIGGER lead_wp7a_import_erase AFTER UPDATE OF erased_at ON public.lead FOR EACH ROW WHEN (((new.erased_at IS NOT NULL) AND (old.erased_at IS NULL))) EXECUTE FUNCTION public._lc_import_row_erase();

CREATE TRIGGER mail_policy_sync_projection AFTER INSERT OR DELETE OR UPDATE OF privacy_url ON public.mail_policy FOR EACH ROW EXECUTE FUNCTION sync._lc_privacy_url_v();

CREATE TRIGGER membership_offboard AFTER INSERT OR DELETE ON public.membership FOR EACH ROW EXECUTE FUNCTION public._lc_member_offboard();

CREATE TRIGGER membership_push_token AFTER DELETE ON public.membership FOR EACH ROW EXECUTE FUNCTION public._lc_push_token_member();

CREATE TRIGGER note_entry_crm_push AFTER INSERT OR UPDATE OF body, deleted_at, lead_id ON public.note_entry FOR EACH ROW EXECUTE FUNCTION public._lc_note_crm_push();

CREATE TRIGGER note_entry_erase_conflicts BEFORE DELETE ON public.note_entry FOR EACH ROW EXECUTE FUNCTION public._lc_note_erase_conflicts();

CREATE TRIGGER note_entry_guard BEFORE UPDATE ON public.note_entry FOR EACH ROW EXECUTE FUNCTION public._lc_note_guard();

CREATE TRIGGER note_entry_sync_projection AFTER INSERT OR DELETE OR UPDATE ON public.note_entry FOR EACH ROW EXECUTE FUNCTION sync._lc_note_v();

CREATE TRIGGER note_entry_sync_projection_truncate AFTER TRUNCATE ON public.note_entry FOR EACH STATEMENT EXECUTE FUNCTION sync._lc_truncate_v();

CREATE TRIGGER tenant_name_sync_projection AFTER UPDATE OF name ON public.tenant FOR EACH ROW WHEN ((old.name IS DISTINCT FROM new.name)) EXECUTE FUNCTION sync._lc_branding_v();

ALTER TABLE ONLY public.account_owner
    ADD CONSTRAINT account_owner_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.analytics_setting
    ADD CONSTRAINT analytics_setting_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.api_export
    ADD CONSTRAINT api_export_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES public.event(tenant_id, id);

ALTER TABLE ONLY public.api_export
    ADD CONSTRAINT api_export_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.api_idempotency
    ADD CONSTRAINT api_idempotency_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.api_key
    ADD CONSTRAINT api_key_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.audit_head
    ADD CONSTRAINT audit_head_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.badge_provider_config
    ADD CONSTRAINT badge_provider_config_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES public.event(tenant_id, id);

ALTER TABLE ONLY public.badge_scan
    ADD CONSTRAINT badge_scan_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id);

ALTER TABLE ONLY public.badge_source
    ADD CONSTRAINT badge_source_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES public.event(tenant_id, id);

ALTER TABLE ONLY public.billing_account
    ADD CONSTRAINT billing_account_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.billing_alert
    ADD CONSTRAINT billing_alert_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.billing_invoice
    ADD CONSTRAINT billing_invoice_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.booth_signal_delivery
    ADD CONSTRAINT booth_signal_delivery_tenant_id_signal_id_fkey FOREIGN KEY (tenant_id, signal_id) REFERENCES public.booth_signal(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.booth_signal_open_count
    ADD CONSTRAINT booth_signal_open_count_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.booth_signal
    ADD CONSTRAINT booth_signal_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES public.event(tenant_id, id);

ALTER TABLE ONLY public.booth_signal
    ADD CONSTRAINT booth_signal_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.brand_asset
    ADD CONSTRAINT brand_asset_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.brand_logo
    ADD CONSTRAINT brand_logo_tenant_id_dark_fkey FOREIGN KEY (tenant_id, dark) REFERENCES public.brand_asset(tenant_id, sha256);

ALTER TABLE ONLY public.brand_logo
    ADD CONSTRAINT brand_logo_tenant_id_dark_png_fkey FOREIGN KEY (tenant_id, dark_png) REFERENCES public.brand_asset(tenant_id, sha256);

ALTER TABLE ONLY public.brand_logo
    ADD CONSTRAINT brand_logo_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES public.event(tenant_id, id);

ALTER TABLE ONLY public.brand_logo
    ADD CONSTRAINT brand_logo_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.brand_logo
    ADD CONSTRAINT brand_logo_tenant_id_light_fkey FOREIGN KEY (tenant_id, light) REFERENCES public.brand_asset(tenant_id, sha256);

ALTER TABLE ONLY public.brand_logo
    ADD CONSTRAINT brand_logo_tenant_id_light_png_fkey FOREIGN KEY (tenant_id, light_png) REFERENCES public.brand_asset(tenant_id, sha256);

ALTER TABLE ONLY public.brand_setting
    ADD CONSTRAINT brand_setting_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.conflict_log
    ADD CONSTRAINT conflict_log_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.consent_history
    ADD CONSTRAINT consent_history_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.consent_notice
    ADD CONSTRAINT consent_notice_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.consent_record
    ADD CONSTRAINT consent_record_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.contact
    ADD CONSTRAINT contact_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.crm_consent_update
    ADD CONSTRAINT crm_consent_update_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.crm_consent_update
    ADD CONSTRAINT crm_consent_update_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.crm_erasure
    ADD CONSTRAINT crm_erasure_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.crm_health
    ADD CONSTRAINT crm_health_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.crm_incident
    ADD CONSTRAINT crm_incident_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.crm_link
    ADD CONSTRAINT crm_link_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.crm_mapping
    ADD CONSTRAINT crm_mapping_tenant_id_integration_id_fkey FOREIGN KEY (tenant_id, integration_id) REFERENCES public.integration(tenant_id, id);

ALTER TABLE ONLY public.crm_rate_limit
    ADD CONSTRAINT crm_rate_limit_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.crm_schema_cache
    ADD CONSTRAINT crm_schema_cache_tenant_id_integration_id_fkey FOREIGN KEY (tenant_id, integration_id) REFERENCES public.integration(tenant_id, id);

ALTER TABLE ONLY public.crm_written
    ADD CONSTRAINT crm_written_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.device_activity
    ADD CONSTRAINT device_activity_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES public.event(tenant_id, id);

ALTER TABLE ONLY public.device
    ADD CONSTRAINT device_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.dsar_request
    ADD CONSTRAINT dsar_request_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.email_asset
    ADD CONSTRAINT email_asset_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.email_message
    ADD CONSTRAINT email_message_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.email_template
    ADD CONSTRAINT email_template_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES public.event(tenant_id, id);

ALTER TABLE ONLY public.event_cost
    ADD CONSTRAINT event_cost_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES public.event(tenant_id, id);

ALTER TABLE ONLY public.event_cost
    ADD CONSTRAINT event_cost_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.event
    ADD CONSTRAINT event_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.event
    ADD CONSTRAINT event_tenant_id_questionnaire_version_id_fkey FOREIGN KEY (tenant_id, questionnaire_version_id) REFERENCES public.questionnaire_version(tenant_id, id);

ALTER TABLE ONLY public.extraction_run
    ADD CONSTRAINT extraction_run_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.followup_draft_quota
    ADD CONSTRAINT followup_draft_quota_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.followup_draft_quota
    ADD CONSTRAINT followup_draft_quota_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.followup_draft
    ADD CONSTRAINT followup_draft_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.followup_draft
    ADD CONSTRAINT followup_draft_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.help_request
    ADD CONSTRAINT help_request_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES public.event(tenant_id, id);

ALTER TABLE ONLY public.help_request
    ADD CONSTRAINT help_request_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.import_job
    ADD CONSTRAINT import_job_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES public.event(tenant_id, id);

ALTER TABLE ONLY public.import_mapping
    ADD CONSTRAINT import_mapping_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.import_part
    ADD CONSTRAINT import_part_tenant_id_job_id_fkey FOREIGN KEY (tenant_id, job_id) REFERENCES public.import_job(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.import_row
    ADD CONSTRAINT import_row_tenant_id_job_id_fkey FOREIGN KEY (tenant_id, job_id) REFERENCES public.import_job(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.integration
    ADD CONSTRAINT integration_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.invite
    ADD CONSTRAINT invite_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.invite
    ADD CONSTRAINT invite_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.app_user(id);

ALTER TABLE ONLY public.join_code
    ADD CONSTRAINT join_code_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.key_account_rule
    ADD CONSTRAINT key_account_rule_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES public.event(tenant_id, id);

ALTER TABLE ONLY public.key_account_rule
    ADD CONSTRAINT key_account_rule_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.lead_account
    ADD CONSTRAINT lead_account_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.lead_account
    ADD CONSTRAINT lead_account_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.lead_entity
    ADD CONSTRAINT lead_entity_tenant_id_contact_id_fkey FOREIGN KEY (tenant_id, contact_id) REFERENCES public.contact(tenant_id, id);

ALTER TABLE ONLY public.lead_entity
    ADD CONSTRAINT lead_entity_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id);

ALTER TABLE ONLY public.lead
    ADD CONSTRAINT lead_person_fk FOREIGN KEY (tenant_id, person_id) REFERENCES public.person(tenant_id, id);

ALTER TABLE ONLY public.lead_sync
    ADD CONSTRAINT lead_sync_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id);

ALTER TABLE ONLY public.lead_task
    ADD CONSTRAINT lead_task_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.lead_task
    ADD CONSTRAINT lead_task_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id);

ALTER TABLE ONLY public.lead
    ADD CONSTRAINT lead_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES public.event(tenant_id, id);

ALTER TABLE ONLY public.licence_payment
    ADD CONSTRAINT licence_payment_tenant_id_licence_id_fkey FOREIGN KEY (tenant_id, licence_id) REFERENCES public.licence(tenant_id, id);

ALTER TABLE ONLY public.licence
    ADD CONSTRAINT licence_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES public.event(tenant_id, id);

ALTER TABLE ONLY public.licence
    ADD CONSTRAINT licence_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.llm_call
    ADD CONSTRAINT llm_call_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.mail_event
    ADD CONSTRAINT mail_event_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.mail_policy
    ADD CONSTRAINT mail_policy_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.mail_ref
    ADD CONSTRAINT mail_ref_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.match_decision
    ADD CONSTRAINT match_decision_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id);

ALTER TABLE ONLY public.member_offboarding
    ADD CONSTRAINT member_offboarding_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.member_offboarding
    ADD CONSTRAINT member_offboarding_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.app_user(id);

ALTER TABLE ONLY public.member_photo
    ADD CONSTRAINT member_photo_set_by_fkey FOREIGN KEY (set_by) REFERENCES public.app_user(id);

ALTER TABLE ONLY public.member_photo
    ADD CONSTRAINT member_photo_tenant_id_user_id_fkey FOREIGN KEY (tenant_id, user_id) REFERENCES public.membership(tenant_id, user_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.membership
    ADD CONSTRAINT membership_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.membership
    ADD CONSTRAINT membership_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.app_user(id);

ALTER TABLE ONLY public.note_entry
    ADD CONSTRAINT note_entry_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.oauth_state
    ADD CONSTRAINT oauth_state_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.oauth_state
    ADD CONSTRAINT oauth_state_tenant_id_integration_id_fkey FOREIGN KEY (tenant_id, integration_id) REFERENCES public.integration(tenant_id, id);

ALTER TABLE ONLY public.organization
    ADD CONSTRAINT organization_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.outbox_event
    ADD CONSTRAINT outbox_event_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.owner_digest
    ADD CONSTRAINT owner_digest_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.person_key_block
    ADD CONSTRAINT person_key_block_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.person_key
    ADD CONSTRAINT person_key_tenant_id_person_id_fkey FOREIGN KEY (tenant_id, person_id) REFERENCES public.person(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.person_merge
    ADD CONSTRAINT person_merge_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.person_suggestion
    ADD CONSTRAINT person_suggestion_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.person_suggestion
    ADD CONSTRAINT person_suggestion_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE ONLY public.person
    ADD CONSTRAINT person_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.push_pref
    ADD CONSTRAINT push_pref_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.push_send
    ADD CONSTRAINT push_send_tenant_id_signal_id_fkey FOREIGN KEY (tenant_id, signal_id) REFERENCES public.booth_signal(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.push_token
    ADD CONSTRAINT push_token_tenant_id_device_id_fkey FOREIGN KEY (tenant_id, device_id) REFERENCES public.device(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.push_token
    ADD CONSTRAINT push_token_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.questionnaire
    ADD CONSTRAINT questionnaire_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.questionnaire_version
    ADD CONSTRAINT questionnaire_version_tenant_id_questionnaire_id_fkey FOREIGN KEY (tenant_id, questionnaire_id) REFERENCES public.questionnaire(tenant_id, id);

ALTER TABLE ONLY public.retention_policy
    ADD CONSTRAINT retention_policy_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.review_item
    ADD CONSTRAINT review_item_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.review_item
    ADD CONSTRAINT review_item_tenant_id_subject_id_fkey FOREIGN KEY (tenant_id, subject_id) REFERENCES public.lead(tenant_id, id);

ALTER TABLE ONLY public.routing_rule
    ADD CONSTRAINT routing_rule_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.routing_rule
    ADD CONSTRAINT routing_rule_tenant_id_owner_user_id_fkey FOREIGN KEY (tenant_id, owner_user_id) REFERENCES public.membership(tenant_id, user_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.seat_assignment
    ADD CONSTRAINT seat_assignment_tenant_id_licence_id_fkey FOREIGN KEY (tenant_id, licence_id) REFERENCES public.licence(tenant_id, id);

ALTER TABLE ONLY public.seat_block
    ADD CONSTRAINT seat_block_tenant_id_licence_id_fkey FOREIGN KEY (tenant_id, licence_id) REFERENCES public.licence(tenant_id, id);

ALTER TABLE ONLY public.sending_domain
    ADD CONSTRAINT sending_domain_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.setup_notice
    ADD CONSTRAINT setup_notice_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES public.event(tenant_id, id);

ALTER TABLE ONLY public.setup_state
    ADD CONSTRAINT setup_state_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES public.event(tenant_id, id);

ALTER TABLE ONLY public.stripe_event
    ADD CONSTRAINT stripe_event_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.suppression
    ADD CONSTRAINT suppression_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.sync_attempt
    ADD CONSTRAINT sync_attempt_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id);

ALTER TABLE ONLY public.sync_latency
    ADD CONSTRAINT sync_latency_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id);

ALTER TABLE ONLY public.sync_mutation
    ADD CONSTRAINT sync_mutation_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.teams_channel
    ADD CONSTRAINT teams_channel_tenant_id_event_id_fkey FOREIGN KEY (tenant_id, event_id) REFERENCES public.event(tenant_id, id);

ALTER TABLE ONLY public.teams_channel
    ADD CONSTRAINT teams_channel_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.teams_post
    ADD CONSTRAINT teams_post_tenant_id_channel_id_fkey FOREIGN KEY (tenant_id, channel_id) REFERENCES public.teams_channel(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.tenant_key
    ADD CONSTRAINT tenant_key_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.tenant_secret
    ADD CONSTRAINT tenant_secret_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.usage_event
    ADD CONSTRAINT usage_event_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE ONLY public.webhook_attempt
    ADD CONSTRAINT webhook_attempt_tenant_id_delivery_id_fkey FOREIGN KEY (tenant_id, delivery_id) REFERENCES public.webhook_delivery(tenant_id, id);

ALTER TABLE ONLY public.webhook_delivery
    ADD CONSTRAINT webhook_delivery_tenant_id_outbox_id_fkey FOREIGN KEY (tenant_id, outbox_id) REFERENCES public.outbox_event(tenant_id, id);

ALTER TABLE ONLY public.webhook_delivery
    ADD CONSTRAINT webhook_delivery_tenant_id_subscription_id_fkey FOREIGN KEY (tenant_id, subscription_id) REFERENCES public.webhook_subscription(tenant_id, id);

ALTER TABLE ONLY public.webhook_secret
    ADD CONSTRAINT webhook_secret_tenant_id_subscription_id_fkey FOREIGN KEY (tenant_id, subscription_id) REFERENCES public.webhook_subscription(tenant_id, id);

ALTER TABLE ONLY public.webhook_subscription
    ADD CONSTRAINT webhook_subscription_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id);

ALTER TABLE public.account_owner ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.analytics_setting ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.api_export ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.api_idempotency ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.api_key ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.app_user ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.audit_head ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;

CREATE POLICY auth_definer ON public.api_key TO leadfair_owner USING (true) WITH CHECK (true);

CREATE POLICY auth_definer ON public.app_user TO leadfair_owner USING (true) WITH CHECK (true);

CREATE POLICY auth_definer ON public.auth_session TO leadfair_owner USING (true) WITH CHECK (true);

CREATE POLICY auth_definer ON public.invite TO leadfair_owner USING (true) WITH CHECK (true);

CREATE POLICY auth_definer ON public.join_code TO leadfair_owner USING (true) WITH CHECK (true);

CREATE POLICY auth_definer ON public.member_offboarding FOR SELECT TO leadfair_owner USING (true);

CREATE POLICY auth_definer ON public.membership FOR SELECT TO leadfair_owner USING (true);

CREATE POLICY auth_definer ON public.sign_in_link TO leadfair_owner USING (true) WITH CHECK (true);

CREATE POLICY auth_definer ON public.tenant FOR SELECT TO leadfair_owner USING (true);

CREATE POLICY auth_definer ON public.user_mfa TO leadfair_owner USING (true) WITH CHECK (true);

ALTER TABLE public.auth_session ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.badge_provider_config ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.badge_scan ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.badge_source ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.billing_account ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.billing_alert ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.billing_invoice ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.booth_signal ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.booth_signal_delivery ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.booth_signal_open_count ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.brand_asset ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.brand_logo ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.brand_setting ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.conflict_log ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.consent_history ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.consent_notice ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.consent_record ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.contact ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.crm_consent_update ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.crm_entity_link ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.crm_erasure ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.crm_health ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.crm_incident ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.crm_link ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.crm_mapping ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.crm_rate_limit ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.crm_schema_cache ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.crm_written ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.device ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.device_activity ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.dsar_request ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.email_asset ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.email_message ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.email_template ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.event ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.event_cost ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.extraction_run ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.followup_draft ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.followup_draft_quota ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.help_request ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.import_job ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.import_mapping ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.import_part ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.import_row ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.integration ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.invite ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.join_code ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.key_account_rule ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.lead ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.lead_account ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.lead_entity ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.lead_sync ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.lead_task ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.licence ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.licence_payment ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.llm_call ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.mail_event ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.mail_policy ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.mail_ref ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.match_decision ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.match_key ENABLE ROW LEVEL SECURITY;

CREATE POLICY member_of_current_tenant ON public.app_user FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.membership m
  WHERE (m.user_id = app_user.id))));

ALTER TABLE public.member_offboarding ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.member_photo ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.membership ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.note_entry ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.oauth_state ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.organization ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.outbox_event ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.owner_digest ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.person ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.person_key ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.person_key_block ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.person_merge ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.person_suggestion ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.push_pref ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.push_send ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.push_token ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.questionnaire ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.questionnaire_version ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.retention_policy ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.review_item ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.routing_rule ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.seat_assignment ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.seat_block ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.sending_domain ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.setup_notice ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.setup_state ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.sign_in_link ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.stripe_event ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.suppression ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.sync_attempt ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.sync_latency ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.sync_mutation ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.teams_channel ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.teams_post ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.tenant ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.account_owner USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.analytics_setting USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.api_export USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.api_idempotency USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.api_key USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.audit_head USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.audit_log USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.badge_provider_config USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.badge_scan USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.badge_source USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.billing_account USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.billing_alert USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.billing_invoice USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.booth_signal USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.booth_signal_delivery USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.booth_signal_open_count USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.brand_asset USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.brand_logo USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.brand_setting USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.conflict_log USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.consent_history USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.consent_notice USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.consent_record USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.contact USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.crm_consent_update USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.crm_entity_link USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.crm_erasure USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.crm_health USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.crm_incident USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.crm_link USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.crm_mapping USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.crm_rate_limit USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.crm_schema_cache USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.crm_written USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.device USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.device_activity USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.dsar_request USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.email_asset USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.email_message USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.email_template USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.event USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.event_cost USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.extraction_run USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.followup_draft USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.followup_draft_quota USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.help_request USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.import_job USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.import_mapping USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.import_part USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.import_row USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.integration USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.invite USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.join_code USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.key_account_rule USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.lead USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.lead_account USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.lead_entity USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.lead_sync USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.lead_task USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.licence USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.licence_payment USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.llm_call USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.mail_event USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.mail_policy USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.mail_ref USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.match_decision USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.match_key USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.member_offboarding USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.member_photo USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.membership USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.note_entry USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.oauth_state USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.organization USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.outbox_event USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.owner_digest USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.person USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.person_key USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.person_key_block USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.person_merge USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.person_suggestion USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.push_pref USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.push_send USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.push_token USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.questionnaire USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.questionnaire_version USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.retention_policy USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.review_item USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.routing_rule USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.seat_assignment USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.seat_block USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.sending_domain USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.setup_notice USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.setup_state USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.stripe_event USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.suppression USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.sync_attempt USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.sync_latency USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.sync_mutation USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.teams_channel USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.teams_post USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.tenant USING ((id = public.app_tenant())) WITH CHECK ((id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.tenant_key USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.tenant_secret USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.usage_event USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.webhook_attempt USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.webhook_delivery USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.webhook_secret USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON public.webhook_subscription USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

ALTER TABLE public.tenant_key ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.tenant_secret ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.usage_event ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.user_mfa ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.webhook_attempt ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.webhook_delivery ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.webhook_secret ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.webhook_subscription ENABLE ROW LEVEL SECURITY;

ALTER TABLE sync.consent_text_v ENABLE ROW LEVEL SECURITY;

ALTER TABLE sync.event_v ENABLE ROW LEVEL SECURITY;

CREATE POLICY feed_read ON sync.consent_text_v FOR SELECT TO leadfair_sync_feed USING (true);

CREATE POLICY feed_read ON sync.event_v FOR SELECT TO leadfair_sync_feed USING (true);

CREATE POLICY feed_read ON sync.help_request_v FOR SELECT TO leadfair_sync_feed USING (true);

CREATE POLICY feed_read ON sync.lead_v FOR SELECT TO leadfair_sync_feed USING (true);

CREATE POLICY feed_read ON sync.note_entry_v FOR SELECT TO leadfair_sync_feed USING (true);

CREATE POLICY feed_read ON sync.team_conversation_v FOR SELECT TO leadfair_sync_feed USING (true);

ALTER TABLE sync.help_request_v ENABLE ROW LEVEL SECURITY;

ALTER TABLE sync.lead_v ENABLE ROW LEVEL SECURITY;

ALTER TABLE sync.note_entry_v ENABLE ROW LEVEL SECURITY;

ALTER TABLE sync.team_conversation_v ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON sync.consent_text_v USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON sync.event_v USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON sync.help_request_v USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON sync.lead_v USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON sync.note_entry_v USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE POLICY tenant_isolation ON sync.team_conversation_v USING ((tenant_id = public.app_tenant())) WITH CHECK ((tenant_id = public.app_tenant()));

CREATE PUBLICATION sync_feed WITH (publish = 'insert, update, delete, truncate');

ALTER PUBLICATION sync_feed ADD TABLE ONLY sync.consent_text_v;

ALTER PUBLICATION sync_feed ADD TABLE ONLY sync.event_v;

ALTER PUBLICATION sync_feed ADD TABLE ONLY sync.help_request_v;

ALTER PUBLICATION sync_feed ADD TABLE ONLY sync.lead_v;

ALTER PUBLICATION sync_feed ADD TABLE ONLY sync.note_entry_v;

ALTER PUBLICATION sync_feed ADD TABLE ONLY sync.team_conversation_v;

REVOKE USAGE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO leadfair_app;

GRANT USAGE ON SCHEMA sync TO leadfair_sync_feed;

REVOKE ALL ON FUNCTION public._lc_backfill_0700() FROM PUBLIC;

REVOKE ALL ON FUNCTION public._lc_backfill_0700_owner() FROM PUBLIC;

REVOKE ALL ON FUNCTION public._lc_backfill_0700_revert() FROM PUBLIC;

REVOKE ALL ON FUNCTION public._lc_backfill_0701() FROM PUBLIC;

REVOKE ALL ON FUNCTION public._lc_backfill_0701_revert() FROM PUBLIC;

GRANT ALL ON FUNCTION public._lc_capturer_owner(p_tenant uuid, p_event uuid, p_principal text) TO leadfair_app;

GRANT ALL ON FUNCTION public._lc_country_code(p text) TO leadfair_app;

REVOKE ALL ON FUNCTION public._lc_doi_release() FROM PUBLIC;
GRANT ALL ON FUNCTION public._lc_doi_release() TO leadfair_app;

GRANT ALL ON FUNCTION public._lc_doi_schedule(p_tenant uuid, p_record uuid, p_event uuid) TO leadfair_app;

REVOKE ALL ON FUNCTION public._lc_lead_event_data(p_tenant uuid, p_lead uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public._lc_lead_event_data(p_tenant uuid, p_lead uuid) TO leadfair_app;

REVOKE ALL ON FUNCTION public._lc_lead_sync_webhooks() FROM PUBLIC;
GRANT ALL ON FUNCTION public._lc_lead_sync_webhooks() TO leadfair_app;

REVOKE ALL ON FUNCTION public._lc_lead_webhooks() FROM PUBLIC;
GRANT ALL ON FUNCTION public._lc_lead_webhooks() TO leadfair_app;

REVOKE ALL ON FUNCTION public._lc_mail_ref() FROM PUBLIC;
GRANT ALL ON FUNCTION public._lc_mail_ref() TO leadfair_app;

GRANT ALL ON FUNCTION public._lc_norm_company(p text) TO leadfair_app;

GRANT ALL ON FUNCTION public._lc_norm_domain(p text) TO leadfair_app;

REVOKE ALL ON FUNCTION public._lc_notice_schedule() FROM PUBLIC;
GRANT ALL ON FUNCTION public._lc_notice_schedule() TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.lead TO leadfair_app;

REVOKE ALL ON FUNCTION public._lc_push_token_session() FROM PUBLIC;

GRANT ALL ON FUNCTION public._lc_reroute(p_tenant uuid, p_event uuid) TO leadfair_app;

REVOKE ALL ON FUNCTION public._lc_rev() FROM PUBLIC;
GRANT ALL ON FUNCTION public._lc_rev() TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.routing_rule TO leadfair_app;

GRANT ALL ON FUNCTION public._lc_route(p_tenant uuid, p_event uuid, p_contact jsonb) TO leadfair_app;

REVOKE ALL ON FUNCTION public._lc_session_offboard(p_tenant uuid, p_user uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public._lc_session_offboard(p_tenant uuid, p_user uuid) TO leadfair_app;

GRANT ALL ON FUNCTION public._lc_team_mentions(p_tenant uuid, p_lead uuid, p_ids uuid[]) TO leadfair_app;

REVOKE ALL ON FUNCTION public._lc_webhook_creator_ok(p_tenant uuid, p_created_by text, p_type text) FROM PUBLIC;
GRANT ALL ON FUNCTION public._lc_webhook_creator_ok(p_tenant uuid, p_created_by text, p_type text) TO leadfair_app;

GRANT ALL ON FUNCTION public.app_tenant() TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_api_key(p_id uuid, p_secret_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_api_key(p_id uuid, p_secret_hash text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_api_key_active(p_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_api_key_active(p_id uuid) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_drain_cutoff(p_tenant uuid, p_user uuid, p_session uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_drain_cutoff(p_tenant uuid, p_user uuid, p_session uuid) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_invite_tenant(p_id uuid, p_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_invite_tenant(p_id uuid, p_hash text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_join_tenant(p_id uuid, p_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_join_tenant(p_id uuid, p_hash text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_link_consume(p_id uuid, p_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_link_consume(p_id uuid, p_hash text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_link_create(p_id uuid, p_hash text, p_email text, p_purpose text, p_expires timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_link_create(p_id uuid, p_hash text, p_email text, p_purpose text, p_expires timestamp with time zone) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_link_peek(p_id uuid, p_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_link_peek(p_id uuid, p_hash text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_memberships(p_issuer text, p_subject text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_memberships(p_issuer text, p_subject text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_memberships_v2(p_issuer text, p_subject text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_memberships_v2(p_issuer text, p_subject text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_mfa_accept(p_issuer text, p_subject text, p_step bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_mfa_accept(p_issuer text, p_subject text, p_step bigint) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_mfa_enrol(p_issuer text, p_subject text, p_sealed text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_mfa_enrol(p_issuer text, p_subject text, p_sealed text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_mfa_fail(p_issuer text, p_subject text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_mfa_fail(p_issuer text, p_subject text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_mfa_get(p_issuer text, p_subject text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_mfa_get(p_issuer text, p_subject text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_mfa_reset(p_issuer text, p_subject text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_mfa_reset(p_issuer text, p_subject text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_mfa_set_recovery(p_issuer text, p_subject text, p_hashes text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_mfa_set_recovery(p_issuer text, p_subject text, p_hashes text[]) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_mfa_use_recovery(p_issuer text, p_subject text, p_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_mfa_use_recovery(p_issuer text, p_subject text, p_hash text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_offboarded(p_tenant uuid, p_issuer text, p_subject text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_offboarded(p_tenant uuid, p_issuer text, p_subject text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_session_bind(p_id uuid, p_hash text, p_tenant uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_session_bind(p_id uuid, p_hash text, p_tenant uuid) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_session_check(p_id uuid, p_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_session_check(p_id uuid, p_hash text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_session_devices(p_issuer text, p_subject text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_session_devices(p_issuer text, p_subject text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_session_keep_upload(p_id uuid, p_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_session_keep_upload(p_id uuid, p_hash text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_session_open(p_id uuid, p_hash text, p_issuer text, p_subject text, p_email text, p_kind text, p_device text, p_mfa boolean, p_via text, p_expires timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_session_open(p_id uuid, p_hash text, p_issuer text, p_subject text, p_email text, p_kind text, p_device text, p_mfa boolean, p_via text, p_expires timestamp with time zone) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_session_touch(p_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_session_touch(p_id uuid) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_session_update(p_id uuid, p_hash text, p_expires timestamp with time zone, p_mfa boolean, p_revoke text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_session_update(p_id uuid, p_hash text, p_expires timestamp with time zone, p_mfa boolean, p_revoke text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.auth_touch_api_key(p_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.auth_touch_api_key(p_id uuid) TO leadfair_app;

REVOKE ALL ON FUNCTION public.ensure_user(p_issuer text, p_subject text, p_email text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.ensure_user(p_issuer text, p_subject text, p_email text) TO leadfair_app;

REVOKE ALL ON FUNCTION public.ensure_user_named(p_issuer text, p_subject text, p_email text, p_name text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.ensure_user_named(p_issuer text, p_subject text, p_email text, p_name text) TO leadfair_app;

GRANT ALL ON FUNCTION public.lead_email_consent(p_tenant uuid, p_lead uuid) TO leadfair_app;

GRANT ALL ON FUNCTION public.lead_marketing_permission(p_tenant uuid, p_lead uuid) TO leadfair_app;

REVOKE ALL ON FUNCTION public.maintenance_tenants() FROM PUBLIC;
GRANT ALL ON FUNCTION public.maintenance_tenants() TO leadfair_app;

REVOKE ALL ON FUNCTION public.push_dead_sessions(p_ids uuid[]) FROM PUBLIC;
GRANT ALL ON FUNCTION public.push_dead_sessions(p_ids uuid[]) TO leadfair_app;

REVOKE ALL ON FUNCTION public.sched_tenant_ids() FROM PUBLIC;
GRANT ALL ON FUNCTION public.sched_tenant_ids() TO leadfair_app;

REVOKE ALL ON FUNCTION public.webhook_emit(p_type text, p_aggregate_id text, p_event_id uuid, p_data jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION public.webhook_emit(p_type text, p_aggregate_id text, p_event_id uuid, p_data jsonb) TO leadfair_app;

REVOKE ALL ON FUNCTION sync._lc_badge_source_v() FROM PUBLIC;

REVOKE ALL ON FUNCTION sync._lc_branding_v() FROM PUBLIC;

REVOKE ALL ON FUNCTION sync._lc_consent_v() FROM PUBLIC;

REVOKE ALL ON FUNCTION sync._lc_event_v() FROM PUBLIC;

REVOKE ALL ON FUNCTION sync._lc_help_v() FROM PUBLIC;

REVOKE ALL ON FUNCTION sync._lc_lead_v() FROM PUBLIC;

REVOKE ALL ON FUNCTION sync._lc_note_v() FROM PUBLIC;

REVOKE ALL ON FUNCTION sync._lc_privacy_url_v() FROM PUBLIC;

GRANT SELECT ON TABLE sync.consent_text_v TO leadfair_sync_feed;

REVOKE ALL ON FUNCTION sync._lc_put_consent_v(r sync.consent_text_v) FROM PUBLIC;

GRANT SELECT ON TABLE sync.help_request_v TO leadfair_sync_feed;

REVOKE ALL ON FUNCTION sync._lc_put_help_v(r sync.help_request_v) FROM PUBLIC;

GRANT SELECT ON TABLE sync.lead_v TO leadfair_sync_feed;

REVOKE ALL ON FUNCTION sync._lc_put_lead_v(r sync.lead_v) FROM PUBLIC;

GRANT SELECT ON TABLE sync.note_entry_v TO leadfair_sync_feed;

REVOKE ALL ON FUNCTION sync._lc_put_note_v(r sync.note_entry_v) FROM PUBLIC;

GRANT SELECT ON TABLE sync.team_conversation_v TO leadfair_sync_feed;

REVOKE ALL ON FUNCTION sync._lc_put_team_v(r sync.team_conversation_v) FROM PUBLIC;

REVOKE ALL ON FUNCTION sync._lc_team_v(p_op text, p_old public.lead, p_new public.lead) FROM PUBLIC;

REVOKE ALL ON FUNCTION sync._lc_truncate_v() FROM PUBLIC;

REVOKE ALL ON FUNCTION sync.branding_of(p_tenant uuid, p_event uuid) FROM PUBLIC;

GRANT SELECT,INSERT ON TABLE public.consent_notice TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.event TO leadfair_app;

GRANT SELECT ON TABLE sync.event_v TO leadfair_sync_feed;

GRANT SELECT,INSERT ON TABLE public.help_request TO leadfair_app;

GRANT UPDATE(lead_id) ON TABLE public.help_request TO leadfair_app;

GRANT UPDATE(topic) ON TABLE public.help_request TO leadfair_app;

GRANT UPDATE(answered_by_user_id) ON TABLE public.help_request TO leadfair_app;

GRANT UPDATE(answered_by_label) ON TABLE public.help_request TO leadfair_app;

GRANT UPDATE(answered_at) ON TABLE public.help_request TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.note_entry TO leadfair_app;

REVOKE ALL ON FUNCTION sync.rebuild() FROM PUBLIC;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.account_owner TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.analytics_setting TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.api_export TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.api_idempotency TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.api_key TO leadfair_app;

GRANT SELECT ON TABLE public.app_user TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.audit_head TO leadfair_app;

GRANT SELECT,INSERT ON TABLE public.audit_log TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.badge_provider_config TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.badge_scan TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.badge_source TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.billing_account TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.billing_alert TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.billing_invoice TO leadfair_app;

GRANT SELECT,INSERT,DELETE ON TABLE public.booth_signal TO leadfair_app;

GRANT SELECT,INSERT,DELETE ON TABLE public.booth_signal_delivery TO leadfair_app;

GRANT UPDATE(status) ON TABLE public.booth_signal_delivery TO leadfair_app;

GRANT UPDATE(attempts) ON TABLE public.booth_signal_delivery TO leadfair_app;

GRANT UPDATE(next_attempt_at) ON TABLE public.booth_signal_delivery TO leadfair_app;

GRANT UPDATE(lease_until) ON TABLE public.booth_signal_delivery TO leadfair_app;

GRANT UPDATE(last_error) ON TABLE public.booth_signal_delivery TO leadfair_app;

GRANT UPDATE(updated_at) ON TABLE public.booth_signal_delivery TO leadfair_app;

GRANT UPDATE(done_at) ON TABLE public.booth_signal_delivery TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.booth_signal_open_count TO leadfair_app;

GRANT SELECT,INSERT,DELETE ON TABLE public.brand_asset TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.brand_logo TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.brand_setting TO leadfair_app;

GRANT SELECT,INSERT,DELETE ON TABLE public.conflict_log TO leadfair_app;

GRANT SELECT,INSERT,DELETE ON TABLE public.consent_history TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.consent_record TO leadfair_app;

GRANT SELECT ON TABLE public.consent_text_current TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.contact TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.crm_consent_update TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.crm_entity_link TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.crm_erasure TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.crm_health TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.crm_incident TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.crm_link TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.crm_mapping TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.crm_rate_limit TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.crm_schema_cache TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.crm_written TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.device TO leadfair_app;

GRANT UPDATE(pending_count) ON TABLE public.device TO leadfair_app;

GRANT UPDATE(pending_reported_at) ON TABLE public.device TO leadfair_app;

GRANT SELECT,INSERT ON TABLE public.device_activity TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.dsar_request TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.email_asset TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.email_message TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.email_template TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.event_cost TO leadfair_app;

GRANT SELECT,INSERT,DELETE ON TABLE public.extraction_run TO leadfair_app;

GRANT SELECT,INSERT,DELETE ON TABLE public.followup_draft TO leadfair_app;

GRANT UPDATE(sent_at) ON TABLE public.followup_draft TO leadfair_app;

GRANT UPDATE(sent_by) ON TABLE public.followup_draft TO leadfair_app;

GRANT UPDATE(sent_note_id) ON TABLE public.followup_draft TO leadfair_app;

GRANT UPDATE(sent_subject) ON TABLE public.followup_draft TO leadfair_app;

GRANT UPDATE(sent_body) ON TABLE public.followup_draft TO leadfair_app;

GRANT SELECT,INSERT,DELETE ON TABLE public.followup_draft_quota TO leadfair_app;

GRANT UPDATE(n) ON TABLE public.followup_draft_quota TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.import_job TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.import_mapping TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.import_part TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.import_row TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.integration TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.invite TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.join_code TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.key_account_rule TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.lead_account TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.lead_entity TO leadfair_app;

GRANT USAGE ON SEQUENCE public.lead_rev_seq TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.lead_sync TO leadfair_app;

GRANT SELECT,INSERT,DELETE ON TABLE public.lead_task TO leadfair_app;

GRANT UPDATE(done_at) ON TABLE public.lead_task TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.licence TO leadfair_app;

GRANT SELECT,INSERT ON TABLE public.licence_payment TO leadfair_app;

GRANT SELECT,INSERT ON TABLE public.llm_call TO leadfair_app;

GRANT SELECT,INSERT ON TABLE public.mail_event TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.mail_policy TO leadfair_app;

GRANT SELECT,INSERT,DELETE ON TABLE public.mail_ref TO leadfair_app;

GRANT SELECT,INSERT ON TABLE public.match_decision TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.match_key TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.member_offboarding TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.member_photo TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.membership TO leadfair_app;

GRANT UPDATE(access_until) ON TABLE public.membership TO leadfair_app;

GRANT UPDATE(pending_since) ON TABLE public.membership TO leadfair_app;

GRANT UPDATE(phone) ON TABLE public.membership TO leadfair_app;

GRANT UPDATE(teams_address) ON TABLE public.membership TO leadfair_app;

GRANT UPDATE(teams_address_off) ON TABLE public.membership TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.oauth_state TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.organization TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.outbox_event TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.owner_digest TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.person TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.person_key TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.person_key_block TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.person_merge TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.person_suggestion TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.push_pref TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.push_send TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.push_token TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.questionnaire TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.questionnaire_version TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.retention_policy TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.review_item TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.seat_assignment TO leadfair_app;

GRANT SELECT,INSERT,DELETE ON TABLE public.seat_block TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.sending_domain TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.setup_notice TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.setup_state TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.stripe_event TO leadfair_app;

GRANT SELECT,INSERT ON TABLE public.suppression TO leadfair_app;

GRANT SELECT,INSERT,DELETE ON TABLE public.sync_attempt TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.sync_latency TO leadfair_app;

GRANT SELECT,INSERT ON TABLE public.sync_mutation TO leadfair_app;

GRANT SELECT,INSERT,DELETE ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(name) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(url_sealed) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(url_tail) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(card_types) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(language) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(mentions) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(digest_time) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(status) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(broken_code) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(broken_at) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(consecutive_failures) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(last_success_at) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(last_failure_at) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(last_error) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(warn_mail_at) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(updated_at) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(version) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(retry_after_until) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(last_test_at) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(hide_captured_by) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(flow_owner) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(flow_owner_user_id) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(confirmed_at) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(dropped) ON TABLE public.teams_channel TO leadfair_app;

GRANT UPDATE(warn_pending) ON TABLE public.teams_channel TO leadfair_app;

GRANT SELECT,INSERT,DELETE ON TABLE public.teams_post TO leadfair_app;

GRANT UPDATE(status) ON TABLE public.teams_post TO leadfair_app;

GRANT UPDATE(attempts) ON TABLE public.teams_post TO leadfair_app;

GRANT UPDATE(next_attempt_at) ON TABLE public.teams_post TO leadfair_app;

GRANT UPDATE(lease_until) ON TABLE public.teams_post TO leadfair_app;

GRANT UPDATE(http_status) ON TABLE public.teams_post TO leadfair_app;

GRANT UPDATE(last_error) ON TABLE public.teams_post TO leadfair_app;

GRANT UPDATE(merged_into) ON TABLE public.teams_post TO leadfair_app;

GRANT UPDATE(bytes) ON TABLE public.teams_post TO leadfair_app;

GRANT UPDATE(sent_at) ON TABLE public.teams_post TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.tenant TO leadfair_app;

GRANT SELECT,INSERT ON TABLE public.tenant_key TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.tenant_secret TO leadfair_app;

GRANT SELECT,INSERT ON TABLE public.usage_event TO leadfair_app;

GRANT SELECT,INSERT,DELETE ON TABLE public.webhook_attempt TO leadfair_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.webhook_delivery TO leadfair_app;

GRANT SELECT,INSERT,DELETE ON TABLE public.webhook_secret TO leadfair_app;

GRANT SELECT,INSERT,UPDATE ON TABLE public.webhook_subscription TO leadfair_app;
