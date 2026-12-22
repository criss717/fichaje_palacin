'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

let mod;
const load = () => (mod ??= import('../src/utils/attendanceQueue.js'));

const USER = 'user-a';
const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const SERVER = '33333333-3333-4333-8333-333333333333';
const T1 = '2026-01-01T10:00:00.000Z';
const T2 = '2026-01-01T18:00:00.000Z';

const memory = () => {
  const values = new Map();
  return {
    values,
    async getItem(key) { return values.has(key) ? values.get(key) : null; },
    async setItem(key, value) { values.set(key, value); },
  };
};

const row = (id, entry_type, timestamp) => ({ id, entry_type, timestamp, request_id: null });

const emptySnapshot = () => ({ entries: [], latest: null });

const registered = () => (params) => ({
  data: { status: 'registered', request_id: params.p_request_id, id: SERVER },
  error: null,
  status: 200,
});

const unknownTransport = () => () => { throw new Error('network down'); };
const rpcBuilder = execute => ({
  abortSignal(signal) { this.signal = signal; return this; },
  then(resolve, reject) { return Promise.resolve().then(() => execute(this.signal)).then(resolve, reject); },
});

const setup = async ({ rpc = registered(), snapshot = emptySnapshot() } = {}) => {
  const { createAttendanceQueue } = await load();
  const calls = [];
  let serverRows = [], readGate = null, readCount = 0;
  const supabase = {
    setRows(rows) { serverRows = rows; },
    gateReads(gate) { readGate = gate; },
    get readCount() { return readCount; },
    from() {
      const query = { select() { return this; }, eq() { return this; }, gte() { return this; },
        lt() { return this; }, order() { return this; }, limit() { return this; }, abortSignal() { return this; },
        then(resolve, reject) { readCount++; return Promise.resolve().then(async () => {
          if (readGate) await readGate();
          return { data: serverRows, error: null };
        }).then(resolve, reject); } };
      return query;
    },
    auth: { async getUser() { return { data: { user: { id: USER } }, error: null }; } },
    rpc(name, params) {
      return rpcBuilder(() => {
        calls.push({ name, params });
        return rpc(params);
      });
    },
  };
  const storage = memory();
  const queue = createAttendanceQueue({ storage, supabase });
  if (snapshot) await queue.refresh(USER, snapshot);
  return { queue, storage, calls, supabase };
};

const location = { latitude: -34.6, longitude: -58.4, accuracy: 12 };

test('a punch never becomes durable without a verified snapshot', async () => {
  const { queue } = await setup({ snapshot: null });
  const result = await queue.capture(USER, { type: 'entrada', location, timestamp: T1, requestId: ID1 });

  assert.equal(result.status, 'unverified');
  assert.equal((await queue.read(USER)).pending.length, 0);
});

test('a captured punch is stored before it is sent and confirmed once', async () => {
  const { queue, calls } = await setup();
  const result = await queue.capture(USER, { type: 'entrada', location, timestamp: T1, requestId: ID1 });

  assert.equal(result.status, 'confirmed');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.p_request_id, ID1);
  const state = await queue.read(USER);
  assert.equal(state.pending.length, 0);
  assert.equal(state.confirmed.length, 1);
});

test('a canceled capture retains the FIFO and original ids for a later retry', async () => {
  const { queue, calls, supabase } = await setup({ rpc: unknownTransport() });
  await queue.capture(USER, { type: 'entrada', location, timestamp: T1, requestId: ID1 });
  calls.length = 0;
  supabase.rpc = (name, params) => rpcBuilder(() => { calls.push({ name, params }); return registered()(params); });
  const controller = new AbortController();
  controller.abort();
  const result = await queue.capture(USER, { type: 'salida', location, timestamp: T2, requestId: ID2 }, { signal: controller.signal });

  assert.equal(result.status, 'pending');
  assert.equal(result.requestId, ID2);
  assert.equal(calls.length, 0);
  assert.deepEqual((await queue.read(USER)).pending.map(item => item.event.request_id), [ID1, ID2]);

  assert.equal((await queue.drain(USER)).outcome, 'confirmed');
  assert.deepEqual(calls.map(call => call.params.p_request_id), [ID1, ID2]);
  assert.equal((await queue.read(USER)).pending.length, 0);
});

test('cancellation during the durable write still stores the punch before deferring the send', async t => {
  const { queue, storage, calls } = await setup();
  const writeItem = storage.setItem;
  let releaseWrite;
  let notifyWrite;
  const waiting = new Promise(resolve => { notifyWrite = resolve; });
  const blocked = new Promise(resolve => { releaseWrite = resolve; });
  t.after(() => releaseWrite());
  storage.setItem = async (key, value) => { notifyWrite(); await blocked; return writeItem(key, value); };
  const controller = new AbortController();
  const capture = queue.capture(USER, { type: 'entrada', location, timestamp: T1, requestId: ID1 }, { signal: controller.signal });
  await waiting;
  controller.abort();
  releaseWrite();

  const result = await capture;
  assert.equal(result.status, 'pending');
  assert.equal(result.requestId, ID1);
  assert.equal(calls.length, 0);
  assert.deepEqual((await queue.read(USER)).pending.map(item => item.event.request_id), [ID1]);
});

test('cancellation after one confirmed head leaves the captured FIFO tail pending', async () => {
  const { queue, calls, supabase } = await setup({ rpc: unknownTransport() });
  await queue.capture(USER, { type: 'entrada', location, timestamp: T1, requestId: ID1 });
  calls.length = 0;
  const controller = new AbortController();
  supabase.rpc = (name, params) => rpcBuilder(() => {
    calls.push({ name, params });
    controller.abort();
    return registered()(params);
  });
  const result = await queue.capture(USER, { type: 'salida', location, timestamp: T2, requestId: ID2 }, { signal: controller.signal });

  assert.equal(result.status, 'pending');
  assert.deepEqual(calls.map(call => call.params.p_request_id), [ID1]);
  assert.deepEqual((await queue.read(USER)).pending.map(item => item.event.request_id), [ID2]);
  supabase.rpc = (name, params) => rpcBuilder(() => { calls.push({ name, params }); return registered()(params); });
  assert.equal((await queue.drain(USER)).outcome, 'confirmed');
  assert.deepEqual(calls.map(call => call.params.p_request_id), [ID1, ID2]);
});

test('legacy capture keeps its outcomes through the real Supabase client without a lifecycle signal', async t => {
  const { createClient } = require('@supabase/supabase-js');
  const { createAttendanceQueue } = await load();
  const cases = [
    { name: 'registered', status: 200, body: { status: 'registered', id: SERVER, request_id: ID1 }, expected: 'confirmed' },
    { name: 'replay', status: 200, body: { status: 'already_registered', id: SERVER, request_id: ID1 }, expected: 'confirmed' },
    { name: 'conflict', status: 400, body: { code: 'P0001', message: 'turno', details: null, hint: null }, expected: 'conflict' },
    { name: 'rejection', status: 403, body: { code: '42501', message: 'denied', details: null, hint: null }, expected: 'rejected' },
    { name: 'transport failure', networkError: true, expected: 'pending' },
    { name: 'unconfirmed payload', status: 200, body: {}, expected: 'pending' },
  ];
  for (const item of cases) {
    await t.test(item.name, async () => {
      const requests = [];
      const supabase = createClient('https://attendance.invalid', 'test-key', {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        global: { async fetch(_url, init) {
          requests.push({ signal: init.signal, body: JSON.parse(init.body) });
          if (item.networkError) throw new Error('network down');
          return new Response(JSON.stringify(item.body), { status: item.status, headers: { 'Content-Type': 'application/json' } });
        } },
      });
      supabase.auth.getUser = async () => ({ data: { user: { id: USER } }, error: null });
      supabase.auth.getSession = async () => ({ data: { session: null }, error: null });
      const queue = createAttendanceQueue({ storage: memory(), supabase });
      await queue.refresh(USER, emptySnapshot());
      const result = await queue.capture(USER, { type: 'entrada', location, timestamp: T1, requestId: ID1 });
      assert.equal(result.status, item.expected);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].body.p_request_id, ID1);
      assert.equal(requests[0].signal.aborted, false);
      const state = await queue.read(USER);
      assert.equal(state.pending.length, item.expected === 'confirmed' ? 0 : 1);
      if (state.pending.length) {
        assert.equal(state.pending[0].event.request_id, ID1);
        assert.equal(state.pending[0].conflict, item.expected === 'conflict' ? 'P0001' : null);
      }
    });
  }
});

test('an offline punch stays pending and is retried with the same request id', async () => {
  const { queue, calls, supabase } = await setup({ rpc: unknownTransport() });
  const result = await queue.capture(USER, { type: 'entrada', location, timestamp: T1, requestId: ID1 });

  assert.equal(result.status, 'pending');
  assert.equal((await queue.read(USER)).pending.length, 1);

  supabase.rpc = (name, params) => rpcBuilder(() => { calls.push({ name, params }); return registered()(params); });
  const drained = await queue.drain(USER);

  assert.equal(drained.outcome, 'confirmed');
  assert.equal(calls.at(-1).params.p_request_id, ID1);
  assert.equal((await queue.read(USER)).pending.length, 0);
});

test('an optional submission guard defers the FIFO head without changing the prior drain interface', async () => {
  const { queue, calls, supabase } = await setup({ rpc: unknownTransport() });
  await queue.capture(USER, { type: 'entrada', location, timestamp: T1, requestId: ID1 });
  calls.length = 0;
  supabase.rpc = (name, params) => rpcBuilder(() => { calls.push({ name, params }); return registered()(params); });

  const deferred = await queue.drain(USER, { canSubmit: () => false, signal: new AbortController().signal });
  assert.equal(deferred.outcome, 'deferred');
  assert.equal(deferred.sent, 0);
  assert.equal(calls.length, 0);
  assert.equal((await queue.read(USER)).pending[0].event.request_id, ID1);

  const retried = await queue.drain(USER);
  assert.equal(retried.outcome, 'confirmed');
  assert.equal(calls[0].params.p_request_id, ID1);
  assert.equal((await queue.read(USER)).pending.length, 0);
});

test('a guard without an abortable signal cannot authenticate, send, or change the FIFO', async () => {
  const { queue, storage, calls, supabase } = await setup({ rpc: unknownTransport() });
  await queue.capture(USER, { type: 'entrada', location, timestamp: T1, requestId: ID1 });
  const before = JSON.stringify([...storage.values]);
  calls.length = 0;
  let authCalls = 0;
  supabase.auth.getUser = async () => { authCalls++; return { data: { user: { id: USER } }, error: null }; };
  supabase.rpc = (name, params) => rpcBuilder(() => { calls.push({ name, params }); return registered()(params); });
  for (const signal of [undefined, null, {}, { aborted: false }]) {
    const result = await queue.drain(USER, { canSubmit: () => true, signal });
    assert.equal(result.outcome, 'deferred');
    assert.equal(result.sent, 0);
  }
  assert.equal(authCalls, 0);
  assert.equal(calls.length, 0);
  assert.equal(JSON.stringify([...storage.values]), before);
  assert.equal((await queue.read(USER)).pending[0].event.request_id, ID1);
});

test('a drain sends pending punches in order and stops at the first doubtful one', async () => {
  const { queue, calls, supabase } = await setup({ rpc: unknownTransport() });
  await queue.capture(USER, { type: 'entrada', location, timestamp: T1, requestId: ID1 });
  await queue.capture(USER, { type: 'salida', location, timestamp: T2, requestId: ID2 });
  assert.equal((await queue.read(USER)).pending.length, 2);

  supabase.rpc = (name, params) => rpcBuilder(() => { calls.push({ name, params }); return registered()(params); });
  const before = calls.length;
  const drained = await queue.drain(USER);
  assert.equal(drained.outcome, 'confirmed');
  assert.deepEqual(calls.slice(before).map(call => call.params.p_request_id), [ID1, ID2]);
  assert.equal((await queue.read(USER)).pending.length, 0);

  const ID3 = '44444444-4444-4444-8444-444444444444';
  const T3 = '2026-01-02T09:00:00.000Z';
  supabase.rpc = () => rpcBuilder(unknownTransport());
  const captured = await queue.capture(USER, { type: 'entrada', location, timestamp: T3, requestId: ID3 });
  assert.equal(captured.status, 'pending');

  const doubtful = await queue.drain(USER);
  assert.equal(doubtful.outcome, 'unknown');
  assert.equal((await queue.read(USER)).pending.length, 1);
  assert.equal((await queue.read(USER)).pending[0].event.request_id, ID3);
});

test('repeating a verified empty snapshot remains a successful refresh', async () => {
  const { queue } = await setup({ snapshot: emptySnapshot() });
  assert.equal(await queue.refresh(USER, emptySnapshot()), true);
  assert.equal((await queue.read(USER)).snapshot.latest, null);
});

test('stale same-ID regression is rejected without independent corroboration', async t => {
  const original = row(SERVER, 'salida', T1);
  const newer = { ...original, timestamp: T2 };
  const precise = { ...newer, timestamp: T2.replace('Z', '900Z') };
  for (const [label, entries, stale] of [
    ['ordinary rollback', [newer], original],
    ['sub-millisecond rollback', [precise], { ...precise, timestamp: T2.replace('Z', '100Z') }],
    ['superseded forward copy', [original, row(ID2, 'entrada', '2026-01-01T14:00:00Z')], newer],
  ]) await t.test(label, async () => {
    const snapshot = { entries, latest: entries.at(-1) };
    const { queue, supabase } = await setup({ snapshot });
    supabase.setRows(entries);
    assert.equal(await queue.refresh(USER, { entries: [stale], latest: stale }), false);
    assert.deepEqual((await queue.read(USER)).snapshot, snapshot);
  });
});

test('unstored confirmed receipt requires fresh matching evidence and a current generation', async () => {
  const { queue, supabase } = await setup();
  assert.equal((await queue.capture(USER, { type: 'entrada', location, timestamp: T2, requestId: ID1 })).status, 'confirmed');
  const receipt = (await queue.read(USER)).confirmed[0];
  const corrected = { ...receipt, timestamp: T1 };
  supabase.setRows([receipt]);
  assert.equal(await queue.refresh(USER, { entries: [corrected], latest: corrected }), false);
  assert.equal((await queue.read(USER)).snapshot.latest, null);
  supabase.setRows([corrected]);
  let release, entered, current = true;
  const waiting = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  supabase.gateReads(async () => { entered(); await waiting; });
  const attempt = queue.refresh(USER, { entries: [corrected], latest: corrected }, { isCurrent: () => current });
  await started; current = false; release();
  assert.equal(await attempt, false);
  assert.equal((await queue.read(USER)).snapshot.latest, null);
  supabase.gateReads(null);
  const reads = supabase.readCount;
  assert.equal(await queue.refresh(USER, { entries: [corrected], latest: corrected }), true);
  assert.equal(supabase.readCount - reads, 1);
});

test('backdated latest snapshot requires the same stable identity and type', async () => {
  const latest = row(SERVER, 'salida', T2);
  const { queue, supabase } = await setup({ snapshot: { entries: [latest], latest } });
  for (const candidate of [row(ID1, 'salida', T1), row(SERVER, 'entrada', T1),
    { ...row(SERVER, 'salida', T1), request_id: ID1 }]) {
    assert.equal(await queue.refresh(USER, { entries: [candidate], latest: candidate }), false);
  }
  const corrected = row(SERVER, 'salida', T1);
  assert.equal(await queue.refresh(USER, { entries: [corrected], latest: row(ID2, 'entrada', T1) }), false);
  supabase.setRows([corrected]);
  assert.equal(await queue.refresh(USER, { entries: [corrected], latest: corrected }), true);
  assert.equal((await queue.read(USER)).snapshot.latest.timestamp, T1);
});

test('retained correction anchors never establish incoming freshness', async () => {
  const { queue, supabase } = await setup();
  assert.equal((await queue.capture(USER, { type: 'entrada', location, timestamp: T1, requestId: ID1 })).status, 'confirmed');
  const receipt = (await queue.read(USER)).confirmed[0];
  const corrected = { ...receipt, timestamp: '2026-01-01T09:00:00.000Z' };
  supabase.setRows([corrected]);
  assert.equal(await queue.refresh(USER, { entries: [corrected], latest: corrected }), true);
  const later = row(ID2, 'salida', '2026-01-01T09:30:00.000Z');
  assert.equal(await queue.refresh(USER, { entries: [later], latest: later }), true);
  assert.equal((await queue.read(USER)).snapshot.entries.length, 2);
  assert.equal(await queue.refresh(USER, { entries: [corrected], latest: corrected }), false);
  assert.equal((await queue.read(USER)).snapshot.latest.id, ID2);
});

test('a newer snapshot is applied and an older one is ignored', async () => {
  const { queue } = await setup({ snapshot: emptySnapshot() });
  const newer = { entries: [row(SERVER, 'entrada', T2)], latest: row(SERVER, 'entrada', T2) };
  const older = { entries: [row(ID1, 'entrada', T1)], latest: row(ID1, 'entrada', T1) };

  assert.equal(await queue.refresh(USER, newer), true);
  assert.equal(await queue.refresh(USER, older), false);
  const state = await queue.read(USER);
  assert.equal(state.snapshot.latest.timestamp, T2);
  assert.equal(state.snapshot.entries.length, 1);
});

test('overlapping queue instances cannot replace a newer persisted snapshot with an older one', async () => {
  const { createAttendanceQueue } = await load();
  const base = memory();
  let releaseRead;
  let enteredRead;
  const held = new Promise(resolve => { releaseRead = resolve; });
  const entered = new Promise(resolve => { enteredRead = resolve; });
  let reading = false;
  let reads = 0;
  const storage = {
    values: base.values,
    async getItem(key) {
      const value = await base.getItem(key);
      if (reading && ++reads === 2) { enteredRead(); await held; }
      return value;
    },
    async setItem(key, value) { await base.setItem(key, value); },
  };
  const supabase = { auth: { async getUser() { return { data: { user: { id: USER } }, error: null }; } } };
  const first = createAttendanceQueue({ storage, supabase });
  const second = createAttendanceQueue({ storage, supabase });
  await first.refresh(USER, emptySnapshot());
  const newer = { entries: [row(ID1, 'entrada', T1), row(ID2, 'salida', T2)], latest: row(ID2, 'salida', T2) };
  const older = { entries: [row(ID1, 'entrada', T1)], latest: row(ID1, 'entrada', T1) };

  reading = true;
  const fresh = first.refresh(USER, newer);
  const stale = second.refresh(USER, older);
  await entered;
  releaseRead();
  assert.equal(await fresh, true);
  assert.equal(await stale, false);
  assert.deepEqual((await first.read(USER)).snapshot, newer);
});

test('a snapshot with unusable rows is never applied as empty', async () => {
  const { queue } = await setup({ snapshot: emptySnapshot() });
  const broken = { entries: [{ entry_type: 'entrada', timestamp: T1 }], latest: null };

  assert.equal(await queue.refresh(USER, broken), false);
  const state = await queue.read(USER);
  assert.equal(state.snapshot.latest, null);
  assert.equal(state.snapshot.entries.length, 0);
});

test('a conflicted head blocks new capture instead of stacking punches', async () => {
  const { queue, supabase } = await setup({ rpc: () => ({ data: null, error: { code: 'P0001', message: 'turno', details: null, hint: null }, status: 400 }) });
  const first = await queue.capture(USER, { type: 'entrada', location, timestamp: T1, requestId: ID1 });
  assert.equal(first.status, 'conflict');

  const callsBefore = supabase.rpc.length;
  const second = await queue.capture(USER, { type: 'salida', location, timestamp: T2, requestId: ID2 });

  assert.equal(second.status, 'blocked');
  const state = await queue.read(USER);
  assert.equal(state.pending.length, 1);
  assert.equal(state.pending[0].conflict, 'P0001');
  assert.equal(supabase.rpc.length, callsBefore);
});

test('captured punches get a stable generated identifier', async () => {
  const { queue, calls } = await setup({ rpc: unknownTransport() });
  await queue.capture(USER, { type: 'entrada', location, timestamp: T1 });
  const pending = (await queue.read(USER)).pending[0].event;

  assert.match(pending.request_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(calls[0].params.p_request_id, pending.request_id);
});

test('a network failure while sending still leaves the punch saved', async () => {
  const { queue, supabase } = await setup();
  supabase.auth = {
    async getUser() { throw new Error('NetworkError when attempting to fetch resource.'); },
  };

  const result = await queue.capture(USER, { type: 'entrada', location, timestamp: T1, requestId: ID1 });

  assert.equal(result.status, 'pending');
  const state = await queue.read(USER);
  assert.equal(state.pending.length, 1);
  assert.equal(state.pending[0].event.request_id, ID1);
});
