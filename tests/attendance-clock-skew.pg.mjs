/*
 * In-memory PostgreSQL only; no Supabase connection or repository dependency.
 * Run: PGLITE_MODULE=/absolute/path/to/@electric-sql/pglite node tests/attendance-clock-skew.pg.mjs
 * RED against the unpatched fixture: add --unpatched (expected exit 1).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.PGLITE_MODULE;
if (!modulePath || !isAbsolute(modulePath)) {
  throw new Error('Set PGLITE_MODULE to the absolute path of the @electric-sql/pglite directory');
}
const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--unpatched')) {
  throw new Error('Only --unpatched is supported');
}
const { PGlite } = await import(pathToFileURL(resolve(modulePath, 'dist/index.js')).href);
const db = new PGlite(); // PGlite's default is an in-memory database.

const fixture = `
  create role clock_rpc_owner;
  create role clock_authenticated;
  create role clock_anon;
  create role clock_auditor;
  create schema auth;
  grant usage on schema auth to clock_rpc_owner;
  create function auth.uid() returns uuid language sql stable as $auth$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
  $auth$;

  create table public.users (id uuid primary key);
  insert into public.users (id) values
    ('11111111-1111-4111-8111-111111111111'),
    ('22222222-2222-4222-8222-222222222222');
  create table public.time_entries (
    id bigint generated always as identity primary key,
    user_id uuid not null references public.users(id),
    entry_type text not null,
    timestamp timestamptz not null,
    latitude double precision,
    longitude double precision,
    accuracy real,
    device_type text,
    request_id text not null,
    unique (user_id, request_id)
  );
  alter table public.time_entries owner to clock_rpc_owner;

  create function public.register_offline_punch(
    p_request_id uuid, p_entry_type text, p_captured_at timestamptz,
    p_latitude double precision default null, p_longitude double precision default null,
    p_accuracy real default null, p_gps_timeout boolean default false
  ) returns jsonb language plpgsql security definer
  set search_path = pg_catalog, public
  set statement_timeout = '5s'
  as $function$
declare
  v_user_id uuid := auth.uid();
  v_entry public.time_entries%rowtype;
begin
  if v_user_id is null then
    raise exception 'AUTH_REQUIRED' using errcode = '42501';
  end if;
  if p_request_id is null or p_captured_at is null
     or p_entry_type is null or p_entry_type not in ('entrada', 'salida') then
    raise exception 'INVALID_PUNCH' using errcode = '22023';
  end if;
  if p_gps_timeout is true then
    if p_latitude is not null or p_longitude is not null or p_accuracy is not null then
      raise exception 'INVALID_LOCATION' using errcode = '22023';
    end if;
  elsif p_gps_timeout is distinct from false
     or p_latitude is null or p_longitude is null
     or p_latitude not between -90 and 90
     or p_longitude not between -180 and 180
     or (p_accuracy is not null and (p_accuracy < 0 or p_accuracy >= 'Infinity'::real)) then
    raise exception 'INVALID_LOCATION' using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_user_id::text));
  select * into v_entry
  from public.time_entries
  where user_id = v_user_id and request_id = p_request_id::text;
  if found then
    if row(v_entry.entry_type, v_entry.timestamp, v_entry.latitude,
           v_entry.longitude, v_entry.accuracy)
       is distinct from
       row(p_entry_type, p_captured_at, p_latitude, p_longitude, p_accuracy) then
      raise exception 'REQUEST_ID_CONFLICT' using errcode = 'P0001';
    end if;
    return jsonb_build_object('status', 'already_registered', 'id', v_entry.id);
  end if;
  if p_captured_at > now() or exists (
    select 1
    from public.time_entries
    where user_id = v_user_id and timestamp >= p_captured_at
  ) then
    raise exception 'OFFLINE_PUNCH_REQUIRES_REVIEW' using errcode = 'P0001';
  end if;
  insert into public.time_entries (
    user_id, entry_type, timestamp, latitude, longitude, accuracy, device_type, request_id
  ) values (
    v_user_id, p_entry_type, p_captured_at, p_latitude, p_longitude, p_accuracy,
    'mobile', p_request_id::text
  )
  returning * into v_entry;
  return jsonb_build_object('status', 'registered', 'id', v_entry.id);
end;
$function$;
  alter function public.register_offline_punch(uuid,text,timestamptz,double precision,double precision,real,boolean)
    owner to clock_rpc_owner;
  revoke all on function public.register_offline_punch(uuid,text,timestamptz,double precision,double precision,real,boolean) from public;
  grant execute on function public.register_offline_punch(uuid,text,timestamptz,double precision,double precision,real,boolean) to clock_authenticated;
  grant execute on function public.register_offline_punch(uuid,text,timestamptz,double precision,double precision,real,boolean) to clock_auditor with grant option;

  -- A same-name overload must never be selected or modified.
  create function public.register_offline_punch(
    p_request_id uuid, p_entry_type text, p_captured_at timestamp without time zone,
    p_latitude double precision, p_longitude double precision, p_accuracy real, p_gps_timeout boolean
  ) returns text language plpgsql as $other$
  begin
    if p_captured_at > now() or exists (select 1 where false) then
      return 'future';
    end if;
    return 'past';
  end;
  $other$;
`;

const target = 'public.register_offline_punch(uuid,text,timestamptz,double precision,double precision,real,boolean)';
const overload = 'public.register_offline_punch(uuid,text,timestamp without time zone,double precision,double precision,real,boolean)';
const oldAnchor = 'if p_captured_at > now() or exists (';
const newAnchor = "if p_captured_at > now() + interval '2 minutes' or exists (";
const knownBodyHash = '45e1904c0fadc622d7e977db6601292c00eeb3e07e1b7e24ef792802034f0d2e';
const canonicalBody = body => body.replace(/\r\n?/g, '\n').split('\n')
  .map(line => line.replace(/^[ \t]+|[ \t]+$/g, '')).filter(Boolean).join('\n');
const bodyHash = body => createHash('sha256').update(canonicalBody(body), 'utf8').digest('hex');
const boundary = "now() + interval '2 minutes'";
const userA = '11111111-1111-4111-8111-111111111111';
const userB = '22222222-2222-4222-8222-222222222222';
const requestA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const requestB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const requestC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const requestD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

// Each call is isolated so an expected PostgreSQL error does not abort the shared transaction.
async function punch({ user = userA, request = requestA, captured = boundary, type = 'entrada',
  latitude = null, longitude = null, accuracy = null, gpsTimeout = true, role = 'clock_authenticated' } = {}) {
  assert.ok(['clock_authenticated', 'clock_anon'].includes(role));
  await db.exec('savepoint clock_punch');
  try {
    await db.exec(`set local role ${role}`);
    await db.query("select set_config('request.jwt.claim.sub', $1::text, true)", [user]);
    const { rows: [row] } = await db.query(`
      select public.register_offline_punch(
        $1::uuid, $2::text, (${captured})::timestamptz,
        $3::double precision, $4::double precision, $5::real, $6::boolean
      ) as result
    `, [request, type, latitude, longitude, accuracy, gpsTimeout]);
    await db.exec('reset role; release savepoint clock_punch');
    return row.result;
  } catch (error) {
    await db.exec('rollback to savepoint clock_punch; release savepoint clock_punch');
    throw error;
  }
}

async function expectPgError(action, code, message) {
  await db.exec('savepoint expected_error');
  try {
    await assert.rejects(action, error => {
      assert.equal(error.code, code);
      if (message instanceof RegExp) assert.match(error.message, message);
      else assert.equal(error.message, message);
      return true;
    });
  } finally {
    await db.exec('rollback to savepoint expected_error; release savepoint expected_error');
  }
}

async function definition(signature) {
  const { rows: [row] } = await db.query('select pg_get_functiondef($1::regprocedure) as ddl', [signature]);
  return row.ddl;
}

async function body() {
  const { rows: [row] } = await db.query('select prosrc from pg_proc where oid = $1::regprocedure', [target]);
  return row.prosrc;
}

async function attributes() {
  const { rows: [row] } = await db.query(`
    select p.oid::text as oid, p.proowner::regrole::text as owner, p.proacl::text as acl,
      p.prosecdef as security_definer, p.proconfig::text as config, p.provolatile as volatility,
      p.proparallel as parallel, p.proisstrict as strict, p.proleakproof as leakproof,
      p.pronargdefaults as default_count, p.proargtypes::text as input_types,
      pg_get_function_arguments(p.oid) as arguments, pg_get_function_result(p.oid) as result_type,
      pg_get_function_identity_arguments(p.oid) as identity_arguments,
      has_function_privilege('clock_authenticated', p.oid, 'execute') as authenticated_execute,
      has_function_privilege('clock_anon', p.oid, 'execute') as anon_execute,
      has_function_privilege('clock_auditor', p.oid, 'execute with grant option') as auditor_grant,
      has_table_privilege('clock_authenticated', 'public.time_entries', 'insert') as direct_insert
    from pg_proc p where p.oid = $1::regprocedure
  `, [target]);
  return row;
}

async function entries() {
  return (await db.query(`
    select id::text, user_id::text, entry_type, extract(epoch from timestamp)::text as captured,
      latitude, longitude, accuracy, device_type, request_id
    from public.time_entries order by id
  `)).rows;
}

async function boundaryAssertion() {
  const result = await punch();
  assert.equal(result.status, 'registered');
  assert.ok(result.id);
  const { rows: [stored] } = await db.query(`
    select count(*)::integer as count,
      bool_and(timestamp = now() + interval '2 minutes') as capture_preserved,
      bool_and(user_id = '${userA}'::uuid and request_id = '${requestA}' and device_type = 'mobile') as fields_preserved
    from public.time_entries
  `);
  assert.equal(stored.count, 1);
  assert.equal(stored.capture_preserved, true);
  assert.equal(stored.fields_preserved, true);
  return result.id;
}

let stage = 'fixture setup';
async function check(label, action) {
  stage = label;
  await action();
  console.log(`ok - ${label}`);
}

try {
  const migration = args[0] === '--unpatched' ? null : await readFile(
    new URL('../supabase/migrations/20261214170000_tolerate_offline_punch_clock_skew.sql', import.meta.url), 'utf8');
  await db.exec('begin'); // Every now() below is relative to this one transaction.
  if (migration) {
    await check('missing RPC fails closed without creating it', async () => {
      await expectPgError(() => db.exec(migration), 'P0001', 'ATTENDANCE_RPC_NOT_FOUND');
      const { rows: [row] } = await db.query('select to_regprocedure($1) is null as missing', [target]);
      assert.equal(row.missing, true);
    });
    await check('a different-signature overload cannot satisfy the pinned identity', async () => {
      await db.exec('savepoint other_only');
      try {
        await db.exec(`create function public.register_offline_punch(
          uuid, text, timestamp without time zone, double precision, double precision, real, boolean
        ) returns integer language sql as 'select 1'`);
        const before = await definition(overload);
        await expectPgError(() => db.exec(migration), 'P0001', 'ATTENDANCE_RPC_NOT_FOUND');
        assert.equal(await definition(overload), before);
        const { rows: [row] } = await db.query('select to_regprocedure($1) is null as missing', [target]);
        assert.equal(row.missing, true);
      } finally {
        await db.exec('rollback to savepoint other_only; release savepoint other_only');
      }
    });
  }

  stage = 'fixture setup';
  await db.exec(fixture);
  if (migration) {
    const before = await attributes();
    const original = await definition(target);
    const originalBody = await body();
    const patchedBody = originalBody.replace(oldAnchor, newAnchor);
    const patchedBodyHash = bodyHash(patchedBody);
    const otherBefore = await definition(overload);
    await check(`fixture body SHA-256 ${knownBodyHash}; exact patched SHA-256 ${patchedBodyHash}`, async () => {
      assert.equal(originalBody.split(oldAnchor).length - 1, 1);
      assert.equal(bodyHash(originalBody), knownBodyHash);
      assert.notEqual(patchedBodyHash, knownBodyHash);
      assert.equal(bodyHash(patchedBody.replace(newAnchor, oldAnchor)), knownBodyHash);
    });
    await check('signature, owner, security, defaults, options and grants are preserved', async () => {
      assert.equal(before.input_types, '2950 25 1184 701 701 700 16');
      assert.equal(before.owner, 'clock_rpc_owner');
      assert.equal(before.security_definer, true);
      assert.equal(before.default_count, 4);
      assert.match(before.config, /search_path/);
      assert.match(before.config, /statement_timeout/);
      assert.equal(before.authenticated_execute, true);
      assert.equal(before.anon_execute, false);
      assert.equal(before.auditor_grant, true);
      assert.equal(before.direct_insert, false);
      assert.equal(original.split(oldAnchor).length - 1, 1);
      await db.exec(migration);
      assert.deepEqual(await attributes(), before);
      assert.equal(await definition(target), original.replace(oldAnchor, newAnchor));
      assert.equal(await body(), patchedBody);
      assert.equal(bodyHash(await body()), patchedBodyHash);
      assert.equal(await definition(overload), otherBefore);
    });
  }

  let firstId;
  await check('exact 2-minute boundary is accepted and original capture is preserved', async () => {
    firstId = await boundaryAssertion();
  });

  if (migration) {
    const firstRows = await entries();
    await check('exact retry returns the same ID without a duplicate', async () => {
      assert.deepEqual(await punch(), { status: 'already_registered', id: firstId });
      assert.deepEqual(await entries(), firstRows);
    });
    await check('mismatched replay is REQUEST_ID_CONFLICT and changes nothing', async () => {
      await expectPgError(() => punch({ captured: `${boundary} - interval '1 millisecond'` }), 'P0001', 'REQUEST_ID_CONFLICT');
      assert.deepEqual(await entries(), firstRows);
    });
    await check('2 minutes plus 1 ms is rejected unchanged', async () => {
      await expectPgError(() => punch({ request: requestB, captured: `${boundary} + interval '1 millisecond'` }), 'P0001', 'OFFLINE_PUNCH_REQUIRES_REVIEW');
      assert.deepEqual(await entries(), firstRows);
    });
    await check('equal and backdated new requests remain rejected unchanged', async () => {
      await expectPgError(() => punch({ request: requestB }), 'P0001', 'OFFLINE_PUNCH_REQUIRES_REVIEW');
      await expectPgError(() => punch({ request: requestC, captured: `${boundary} - interval '1 millisecond'` }), 'P0001', 'OFFLINE_PUNCH_REQUIRES_REVIEW');
      assert.deepEqual(await entries(), firstRows);
    });
    await check('another user can register past and increasing future captures', async () => {
      const location = { user: userB, latitude: 40.41, longitude: -3.7, accuracy: 12.5, gpsTimeout: false };
      const first = await punch({ ...location, request: requestB, captured: "now() - interval '30 minutes'" });
      const second = await punch({ ...location, request: requestC, type: 'salida', captured: "now() + interval '1 minute'" });
      const third = await punch({ ...location, request: requestD, captured: "now() + interval '1 minute 1 millisecond'" });
      assert.deepEqual([first.status, second.status, third.status], ['registered', 'registered', 'registered']);
      assert.equal(new Set([first.id, second.id, third.id]).size, 3);
      const rows = await entries();
      assert.equal(rows.length, 4);
      assert.deepEqual(rows.slice(1).map(row => row.user_id), [userB, userB, userB]);
      assert.deepEqual(await punch({ ...location, request: requestD, captured: "now() + interval '1 minute 1 millisecond'" }),
        { status: 'already_registered', id: third.id });
      assert.deepEqual(await entries(), rows);
    });
    await check('authentication, location validation and execute denial remain enforced', async () => {
      const before = await entries();
      await expectPgError(() => punch({ user: '', request: requestD }), '42501', 'AUTH_REQUIRED');
      await expectPgError(() => punch({ request: requestD, latitude: 1 }), '22023', 'INVALID_LOCATION');
      await expectPgError(() => punch({ request: requestD, role: 'clock_anon' }), '42501', 'permission denied for function register_offline_punch');
      assert.deepEqual(await entries(), before);
    });
    await check('already-patched exact shape is an unchanged no-op', async () => {
      const before = await attributes();
      const ddl = await definition(target);
      await db.exec(migration);
      assert.equal(await definition(target), ddl);
      assert.deepEqual(await attributes(), before);
    });

    const patched = await definition(target);
    async function driftCase(replacement, expectedMessage, base = patched) {
      await db.exec('savepoint drift_fixture');
      try {
        const changed = base.replace(newAnchor, replacement);
        assert.notEqual(changed, patched);
        await db.exec(changed);
        const before = await definition(target);
        await expectPgError(() => db.exec(migration), 'P0001', expectedMessage);
        assert.equal(await definition(target), before);
      } finally {
        await db.exec('rollback to savepoint drift_fixture; release savepoint drift_fixture');
      }
      assert.equal(await definition(target), patched);
    }
    await check('unrelated auth drift fails closed for original and patched bodies', async () => {
      const authLine = "raise exception 'AUTH_REQUIRED' using errcode = '42501';";
      assert.equal(patched.split(authLine).length - 1, 1);
      const changedAuth = patched.replace(authLine, "raise exception 'AUTH_REQUIRED' using errcode = '22023';");
      const failures = [];
      for (const [label, anchor] of [['original', oldAnchor], ['patched', newAnchor]]) {
        try {
          await driftCase(anchor, 'ATTENDANCE_RPC_BODY_DRIFT', changedAuth);
        } catch (error) {
          failures.push(`${label}: ${error.message}`);
        }
      }
      assert.equal(failures.length, 0, failures.join('\n'));
    });
    await check('only edge indentation, blank lines and line endings are normalized', async () => {
      for (const anchor of [oldAnchor, newAnchor]) {
        for (const lineEnding of ['\r\n', '\r']) {
          await db.exec('savepoint formatting_fixture');
          try {
            const selected = patched.replace(newAnchor, anchor);
            const parts = selected.split('$function$');
            assert.equal(parts.length, 3);
            const formatted = parts[1].replace(/\r\n?/g, '\n').split('\n')
              .map(line => `\t  ${line} \t`).join(lineEnding);
            await db.exec(`${parts[0]}$function$${lineEnding} \t${lineEnding}${formatted}${lineEnding}$function$${parts[2]}`);
            const before = await definition(target);
            const beforeBody = await body();
            const beforeAttributes = await attributes();
            assert.equal(bodyHash(beforeBody.replace(newAnchor, oldAnchor)), knownBodyHash);
            await db.exec(migration);
            assert.equal(await definition(target), before.replace(oldAnchor, newAnchor));
            assert.equal(await body(), beforeBody.replace(oldAnchor, newAnchor));
            assert.deepEqual(await attributes(), beforeAttributes);
          } finally {
            await db.exec('rollback to savepoint formatting_fixture; release savepoint formatting_fixture');
          }
          assert.equal(await definition(target), patched);
        }
      }
    });
    await check('interior whitespace and literal contents are never normalized', async () => {
      const interiorSpace = patched.replace("raise exception 'AUTH_REQUIRED'", "raise  exception 'AUTH_REQUIRED'");
      const literalSpace = patched.replace("'AUTH_REQUIRED'", "'AUTH_REQUIRED '");
      assert.notEqual(interiorSpace, patched);
      assert.notEqual(literalSpace, patched);
      for (const changed of [interiorSpace, literalSpace]) {
        for (const anchor of [oldAnchor, newAnchor]) {
          await driftCase(anchor, 'ATTENDANCE_RPC_BODY_DRIFT', changed);
        }
      }
    });
    await check('multiline literals fail closed before blank-line normalization', async () => {
      const multiline = patched.replace("'AUTH_REQUIRED'", "'AUTH_\n\nREQUIRED'");
      assert.notEqual(multiline, patched);
      await driftCase(newAnchor, 'ATTENDANCE_RPC_UNSUPPORTED_BODY', multiline);
    });
    const changedPredicate = "if p_captured_at >= now() + interval '2 minutes' or exists (";
    await check('changed predicate fails closed without changing the function', async () => {
      await driftCase(changedPredicate, /^ATTENDANCE_RPC_PREDICATE_DRIFT/);
    });
    await check('changed ordering subquery fails closed with either time anchor', async () => {
      const changedOrder = patched.replace('timestamp >= p_captured_at', 'timestamp > p_captured_at');
      assert.notEqual(changedOrder, patched);
      await driftCase(oldAnchor, 'ATTENDANCE_RPC_BODY_DRIFT', changedOrder);
      await driftCase(newAnchor, 'ATTENDANCE_RPC_BODY_DRIFT', changedOrder);
    });
    await check('duplicate original anchors fail closed', async () => {
      await driftCase(`${oldAnchor}select 1 where false) then null; end if;\n  ${oldAnchor}`,
        /^ATTENDANCE_RPC_PREDICATE_DRIFT/);
    });
    await check('commented anchor is never mistaken for a live predicate', async () => {
      await driftCase(`-- ${oldAnchor}\n  ${changedPredicate}`, 'ATTENDANCE_RPC_UNSUPPORTED_BODY');
    });
    await check('quoted anchor is never mistaken for a live predicate', async () => {
      await driftCase(`perform '${oldAnchor}';\n  ${changedPredicate}`, 'ATTENDANCE_RPC_BODY_DRIFT');
    });
  }
} catch (error) {
  console.error(`not ok - ${stage}`);
  console.error(`${error.code ?? error.name}: ${error.message}`);
  process.exitCode = 1;
} finally {
  await db.close();
}
