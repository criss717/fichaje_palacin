'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

let mod;
const load = () => (mod ??= import('../src/utils/attendanceRpc.js'));

const USER = 'user-a';
const OTHER = 'user-b';
const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const SERVER = '33333333-3333-4333-8333-333333333333';

const memory = () => {
  const values = new Map();
  return {
    values,
    async getItem(key) { return values.has(key) ? values.get(key) : null; },
    async setItem(key, value) { values.set(key, value); },
  };
};

const emptySnapshot = () => ({ entries: [], latest: null });

const event = (request_id, entry_type, timestamp, extra = {}) => ({
  request_id,
  entry_type,
  timestamp,
  latitude: -34.6,
  longitude: -58.4,
  accuracy: 12,
  gps_timeout: false,
  ...extra,
});

const seed = async (events = []) => {
  const { createAttendanceOutbox } = await import('../src/utils/attendanceOutbox.js');
  const storage = memory();
  const outbox = createAttendanceOutbox(storage, { scope: 'project-1' });
  await outbox.replaceSnapshot(USER, emptySnapshot());
  for (const item of events) await outbox.enqueue(USER, item);
  return { storage, outbox };
};

const auth = ({ userId = USER, error = null } = {}) => ({
  async getUser() {
    if (error) return { data: null, error };
    return { data: { user: { id: userId } }, error: null };
  },
});

const rpcBuilder = execute => ({
  abortSignal(signal) { this.signal = signal; return this; },
  then(resolve, reject) { return Promise.resolve().then(() => execute(this.signal)).then(resolve, reject); },
});

const supabaseStub = ({ getUser, rpc } = {}) => {
  const calls = [];
  return {
    calls,
    auth: { getUser: getUser ?? auth().getUser },
    rpc(name, params) {
      return rpcBuilder(() => {
        calls.push({ name, params });
        return typeof rpc === 'function' ? rpc(name, params) : rpc;
      });
    },
  };
};

const bytes = (storage) => JSON.stringify([...storage.values.entries()]);

const registered = (status = 'registered') => ({
  data: { status, request_id: ID1, id: SERVER },
  error: null,
  status: 200,
});

test('direct guarded sync refuses missing or malformed lifecycle signals before auth', async () => {
  const { syncPendingPunch } = await load();
  const { storage, outbox } = await seed([event(ID1, 'entrada', '2026-01-01T10:00:00.000Z')]);
  const before = bytes(storage);
  let authCalls = 0;
  const supabase = supabaseStub({ getUser: async () => { authCalls++; return auth().getUser(); }, rpc: registered() });
  const forged = Object.assign(Object.create(AbortSignal.prototype), { addEventListener() {}, removeEventListener() {} });
  Object.defineProperty(forged, 'aborted', { value: false });
  const overridden = ['aborted', 'addEventListener', 'removeEventListener'].map(name => {
    const signal = new AbortController().signal;
    Object.defineProperty(signal, name, { value: name === 'aborted' ? false : () => {} });
    return signal;
  });
  for (const signal of [undefined, null, {}, { aborted: false, addEventListener() {}, removeEventListener() {} }, Object.create(AbortSignal.prototype), forged, ...overridden]) {
    assert.equal((await syncPendingPunch({ supabase, outbox, userId: USER, canSubmit: () => true, signal })).status, 'deferred');
  }
  assert.equal(authCalls, 0);
  assert.equal(supabase.calls.length, 0);
  assert.equal(bytes(storage), before);
});

for (const [runtime, Controller] of [['native', globalThis.AbortController], ['polyfill', require('abort-controller')]]) {
 test(`real SDK token lookup receives lifecycle abort after the paired guard changes (${runtime})`, async t => {
  const previous = globalThis.AbortController; globalThis.AbortController = Controller;
  t.after(() => { globalThis.AbortController = previous; });
  const { createClient } = require('@supabase/supabase-js');
  const { syncPendingPunch } = await load();
  const { storage, outbox } = await seed([event(ID1, 'entrada', '2026-01-01T10:00:00.000Z')]);
  const before = bytes(storage);
  let release, entered, aborted, posts = 0;
  const held = new Promise(resolve => { release = resolve; });
  const waiting = new Promise(resolve => { entered = resolve; });
  t.after(() => release());
  const supabase = createClient('https://attendance.invalid', 'test-key', {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { async fetch(_url, init) {
      aborted = init.signal?.aborted === true;
      if (aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      posts++;
      return new Response(JSON.stringify(registered().data), { status: 200, headers: { 'Content-Type': 'application/json' } });
    } },
  });
  supabase.auth.getUser = auth().getUser;
  supabase.auth.getSession = async () => { entered(); await held; return { data: { session: null }, error: null }; };
  let active = true;
  const controller = new AbortController();
  const pending = syncPendingPunch({ supabase, outbox, userId: USER, canSubmit: () => active, signal: controller.signal });
  await waiting;
  active = false;
  controller.abort();
  release();
  assert.equal((await pending).status, 'unknown');
  assert.equal(aborted, true);
  assert.equal(posts, 0);
  assert.equal(bytes(storage), before);
  assert.equal((await outbox.read(USER)).pending[0].event.request_id, ID1);
 });
}

test('the real Supabase RPC transport is aborted before timeout releases the caller, then replays the same id', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { createClient } = require('@supabase/supabase-js');
  const { syncPendingPunch } = await load();
  const { outbox } = await seed([event(ID1, 'entrada', '2026-01-01T10:00:00.000Z')]);
  let started;
  const firstStarted = new Promise(resolve => { started = resolve; });
  const requests = [];
  let active = 0;
  let aborts = 0;
  const supabase = createClient('https://attendance.invalid', 'test-key', {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch(_url, init) {
      requests.push({ signal: init.signal, body: JSON.parse(init.body) });
      if (requests.length === 1) {
        active += 1;
        started();
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            active -= 1;
            aborts += 1;
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      }
      assert.equal(active, 0, 'the previous transport must be aborted before reuse');
      return Promise.resolve(new Response(JSON.stringify(registered('already_registered').data), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      }));
    } },
  });
  supabase.auth.getUser = auth().getUser;

  const first = syncPendingPunch({ supabase, outbox, userId: USER, duration: 1000 });
  await firstStarted;
  t.mock.timers.tick(1000);
  const uncertain = await first;
  assert.equal(uncertain.status, 'unknown');
  assert.equal(aborts, 1, 'timeout must abort the actual fetch before the caller can release its lock');
  assert.equal(requests[0].signal.aborted, true);
  assert.equal((await outbox.read(USER)).pending[0].event.request_id, ID1);

  const replay = await syncPendingPunch({ supabase, outbox, userId: USER, duration: 1000 });
  assert.equal(replay.status, 'confirmed');
  assert.deepEqual(requests.map(request => request.body.p_request_id), [ID1, ID1]);
  assert.equal((await outbox.read(USER)).pending.length, 0);
});

test('the real Supabase RPC transport preserves registered response semantics', async () => {
  const { createClient } = require('@supabase/supabase-js');
  const { syncPendingPunch } = await load();
  const { outbox } = await seed([event(ID1, 'entrada', '2026-01-01T10:00:00.000Z')]);
  let signal;
  const supabase = createClient('https://attendance.invalid', 'test-key', {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch(_url, init) {
      signal = init.signal;
      return Promise.resolve(new Response(JSON.stringify(registered().data), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      }));
    } },
  });
  supabase.auth.getUser = auth().getUser;

  const result = await syncPendingPunch({ supabase, outbox, userId: USER });
  assert.equal(result.status, 'confirmed');
  assert.equal(result.serverId, SERVER);
  assert.ok(signal, 'the actual PostgREST request must carry an abort signal');
  assert.equal(signal.aborted, false);
  assert.equal((await outbox.read(USER)).pending.length, 0);
});

test('an empty queue sends nothing', async () => {
  const { syncPendingPunch } = await load();
  const { storage, outbox } = await seed([]);
  const supabase = supabaseStub({ rpc: registered() });
  const before = bytes(storage);

  const result = await syncPendingPunch({ supabase, outbox, userId: USER });

  assert.equal(result.status, 'idle');
  assert.equal(supabase.calls.length, 0);
  assert.equal(bytes(storage), before);
});

test('a registered punch is acknowledged with the original request id', async () => {
  const { syncPendingPunch } = await load();
  const { storage, outbox } = await seed([event(ID1, 'entrada', '2026-01-01T10:00:00.000Z')]);
  const supabase = supabaseStub({ rpc: registered() });

  const result = await syncPendingPunch({ supabase, outbox, userId: USER });

  assert.equal(result.status, 'confirmed');
  assert.equal(supabase.calls.length, 1);
  assert.equal(supabase.calls[0].name, 'register_offline_punch');
  assert.equal(supabase.calls[0].params.p_request_id, ID1);
  assert.equal(supabase.calls[0].params.p_entry_type, 'entrada');
  assert.equal(supabase.calls[0].params.p_captured_at, '2026-01-01T10:00:00.000Z');
  const state = await outbox.read(USER);
  assert.equal(state.pending.length, 0);
  assert.deepEqual(state.confirmed, [{
    id: SERVER, entry_type: 'entrada', timestamp: '2026-01-01T10:00:00.000Z', request_id: ID1,
  }]);
});

test('an already registered replay confirms without a new punch', async () => {
  const { syncPendingPunch } = await load();
  const { storage, outbox } = await seed([event(ID1, 'entrada', '2026-01-01T10:00:00.000Z')]);
  const supabase = supabaseStub({ rpc: registered('already_registered') });

  const result = await syncPendingPunch({ supabase, outbox, userId: USER });

  assert.equal(result.status, 'confirmed');
  const state = await outbox.read(USER);
  assert.equal(state.pending.length, 0);
  assert.equal(state.confirmed.length, 1);
  assert.equal(state.confirmed[0].id, SERVER);
});

test('a turn rule rejection stays as a visible conflict', async () => {
  const { syncPendingPunch } = await load();
  const { storage, outbox } = await seed([event(ID1, 'entrada', '2026-01-01T10:00:00.000Z')]);
  const supabase = supabaseStub({
    rpc: { data: null, error: { code: 'P0001', message: 'Ya existe una entrada', details: null, hint: null }, status: 400 },
  });

  const result = await syncPendingPunch({ supabase, outbox, userId: USER });

  assert.equal(result.status, 'conflict');
  const state = await outbox.read(USER);
  assert.equal(state.pending.length, 1);
  assert.equal(state.pending[0].conflict, 'P0001');
  assert.equal(state.confirmed.length, 0);
});

test('a permission rejection changes nothing and is not a conflict', async () => {
  const { syncPendingPunch } = await load();
  const { storage, outbox } = await seed([event(ID1, 'entrada', '2026-01-01T10:00:00.000Z')]);
  const supabase = supabaseStub({
    rpc: { data: null, error: { code: '42501', message: 'permission denied', details: null, hint: null }, status: 403 },
  });
  const before = bytes(storage);

  const result = await syncPendingPunch({ supabase, outbox, userId: USER });

  assert.equal(result.status, 'rejected');
  assert.equal(bytes(storage), before);
  const state = await outbox.read(USER);
  assert.equal(state.pending[0].conflict, null);
});

test('a transport failure stays unknown so the same id can be retried', async () => {
  const { syncPendingPunch } = await load();
  const { storage, outbox } = await seed([event(ID1, 'entrada', '2026-01-01T10:00:00.000Z')]);
  const supabase = supabaseStub({ rpc: () => { throw new Error('network down'); } });
  const before = bytes(storage);

  const result = await syncPendingPunch({ supabase, outbox, userId: USER });

  assert.equal(result.status, 'unknown');
  assert.equal(bytes(storage), before);
  const state = await outbox.read(USER);
  assert.equal(state.pending[0].event.request_id, ID1);
  assert.equal(state.confirmed.length, 0);
});

test('an unconfirmed payload is never treated as success', async () => {
  const { syncPendingPunch } = await load();
  const { storage, outbox } = await seed([event(ID1, 'entrada', '2026-01-01T10:00:00.000Z')]);
  const supabase = supabaseStub({ rpc: { data: {}, error: null, status: 200 } });
  const before = bytes(storage);

  const result = await syncPendingPunch({ supabase, outbox, userId: USER });

  assert.equal(result.status, 'unknown');
  assert.equal(bytes(storage), before);
});

test('a payload for another request id is not acknowledged', async () => {
  const { syncPendingPunch } = await load();
  const { storage, outbox } = await seed([event(ID1, 'entrada', '2026-01-01T10:00:00.000Z')]);
  const supabase = supabaseStub({
    rpc: { data: { status: 'registered', request_id: ID2, id: SERVER }, error: null, status: 200 },
  });
  const before = bytes(storage);

  const result = await syncPendingPunch({ supabase, outbox, userId: USER });

  assert.equal(result.status, 'unknown');
  assert.equal(bytes(storage), before);
});

test('a different signed in account never sends the queue', async () => {
  const { syncPendingPunch } = await load();
  const { storage, outbox } = await seed([event(ID1, 'entrada', '2026-01-01T10:00:00.000Z')]);
  const supabase = supabaseStub({ getUser: auth({ userId: OTHER }).getUser, rpc: registered() });
  const before = bytes(storage);

  const result = await syncPendingPunch({ supabase, outbox, userId: USER });

  assert.equal(result.status, 'identity-mismatch');
  assert.equal(supabase.calls.length, 0);
  assert.equal(bytes(storage), before);
});

test('a conflicted head blocks without touching later punches', async () => {
  const { syncPendingPunch } = await load();
  const { outbox } = await seed([
    event(ID1, 'entrada', '2026-01-01T10:00:00.000Z'),
    event(ID2, 'salida', '2026-01-01T18:00:00.000Z'),
  ]);
  await outbox.markConflict(USER, ID1, 'P0001');
  const supabase = supabaseStub({ rpc: registered() });

  const result = await syncPendingPunch({ supabase, outbox, userId: USER });

  assert.equal(result.status, 'blocked');
  assert.equal(supabase.calls.length, 0);
  const state = await outbox.read(USER);
  assert.equal(state.pending.length, 2);
  assert.equal(state.pending[1].conflict, null);
});

test('a punch without coordinates is refused unless the gps deadline expired', async () => {
  const { syncPendingPunch } = await load();
  const state = {
    pending: [{
      event: event(ID1, 'entrada', '2026-01-01T10:00:00.000Z', { latitude: null, longitude: null, gps_timeout: false }),
      conflict: null,
    }],
    confirmed: [],
  };
  const outbox = {
    async read() { return state; },
    async acknowledge() { throw new Error('must not acknowledge'); },
    async markConflict() { throw new Error('must not mark'); },
  };
  const supabase = supabaseStub({ rpc: registered() });

  const result = await syncPendingPunch({ supabase, outbox, userId: USER });

  assert.equal(result.status, 'invalid');
  assert.equal(supabase.calls.length, 0);
});
