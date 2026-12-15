-- Patch only the observed RPC; never create it from a copied function body.
do $clock_skew$
declare
  v_signature constant text := 'public.register_offline_punch(uuid,text,timestamptz,double precision,double precision,real,boolean)';
  v_target regprocedure := pg_catalog.to_regprocedure(v_signature);
  v_source text;
  v_definition text;
  v_expected text;
  v_body_to_hash text;
  v_normal_body text := '';
  v_line text;
  v_apply boolean := false;
  -- UTF-8 SHA-256: LF-joined nonblank lines, edge spaces/tabs trimmed, no final LF.
  v_known_body_hash constant text := '45e1904c0fadc622d7e977db6601292c00eeb3e07e1b7e24ef792802034f0d2e';
  v_old constant text := 'if p_captured_at > now() or exists (';
  v_new constant text := 'if p_captured_at > now() + interval ''2 minutes'' or exists (';
  v_old_count integer;
  v_new_count integer;
begin
  if v_target is null then
    raise exception 'ATTENDANCE_RPC_NOT_FOUND';
  end if;

  select p.prosrc, pg_catalog.pg_get_functiondef(p.oid)
  into v_source, v_definition
  from pg_catalog.pg_proc p
  where p.oid = v_target and p.prokind = 'f';
  if not found then
    raise exception 'ATTENDANCE_RPC_NOT_FOUND';
  end if;

  -- These forms are absent from the audited body and complicate safe line normalization.
  if pg_catalog.strpos(v_source, '--') > 0 or pg_catalog.strpos(v_source, '/*') > 0
     or pg_catalog.strpos(v_source, '*/') > 0 or pg_catalog.strpos(v_source, '$') > 0
     or pg_catalog.strpos(v_source, pg_catalog.chr(92)) > 0 or pg_catalog.strpos(v_source, '"') > 0 then
    raise exception 'ATTENDANCE_RPC_UNSUPPORTED_BODY';
  end if;

  v_old_count := (pg_catalog.length(v_definition) - pg_catalog.length(pg_catalog.replace(v_definition, v_old, ''))) / pg_catalog.length(v_old);
  v_new_count := (pg_catalog.length(v_definition) - pg_catalog.length(pg_catalog.replace(v_definition, v_new, ''))) / pg_catalog.length(v_new);
  if v_old_count = 1 and v_new_count = 0 then
    v_body_to_hash := v_source;
    v_expected := pg_catalog.replace(v_definition, v_old, v_new);
    v_apply := true;
  elsif v_old_count = 0 and v_new_count = 1 then
    v_body_to_hash := pg_catalog.replace(v_source, v_new, v_old);
    v_expected := v_definition; -- Accept only the known body with exactly this patch.
  else
    raise exception 'ATTENDANCE_RPC_PREDICATE_DRIFT (old %, patched %)', v_old_count, v_new_count;
  end if;

  -- The audited body has no multiline literals. Reject them before ignoring blank lines.
  v_body_to_hash := pg_catalog.replace(pg_catalog.replace(v_body_to_hash,
    pg_catalog.chr(13) || pg_catalog.chr(10), pg_catalog.chr(10)), pg_catalog.chr(13), pg_catalog.chr(10));
  foreach v_line in array pg_catalog.string_to_array(v_body_to_hash, pg_catalog.chr(10)) loop
    v_line := pg_catalog.btrim(v_line, pg_catalog.chr(32) || pg_catalog.chr(9));
    if v_line <> '' then
      if pg_catalog.strpos(pg_catalog.regexp_replace(v_line, '''([^'']|'''')*''', '', 'g'), '''') > 0 then
        raise exception 'ATTENDANCE_RPC_UNSUPPORTED_BODY';
      end if;
      if v_normal_body <> '' then
        v_normal_body := v_normal_body || pg_catalog.chr(10);
      end if;
      v_normal_body := v_normal_body || v_line;
    end if;
  end loop;
  if pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_normal_body, 'UTF8')), 'hex') <> v_known_body_hash then
    raise exception 'ATTENDANCE_RPC_BODY_DRIFT';
  end if;
  if v_apply then
    execute v_expected;
  end if;

  -- A concurrent drop must not turn CREATE OR REPLACE into a committed recreation.
  if pg_catalog.to_regprocedure(v_signature)::oid is distinct from v_target::oid then
    raise exception 'ATTENDANCE_RPC_IDENTITY_CHANGED';
  end if;
  if pg_catalog.pg_get_functiondef(v_target) is distinct from v_expected then
    raise exception 'ATTENDANCE_RPC_DEFINITION_CHANGED';
  end if;
end;
$clock_skew$;
