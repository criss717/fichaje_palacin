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

const setup = async ({ rpc = registered(), snapshot = emptySnapshot() } = {}) => {
  const { createAttendanceQueue } = await load();
  const calls = [];
  const supabase = {
    auth: { async getUser() { return { data: { user: { id: USER } }, error: null }; } },
    rpc(name, params) {
      calls.push({ name, params });
      return Promise.resolve(rpc(params));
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

test('an offline punch stays pending and is retried with the same request id', async () => {
  const { queue, calls, supabase } = await setup({ rpc: unknownTransport() });
  const result = await queue.capture(USER, { type: 'entrada', location, timestamp: T1, requestId: ID1 });

  assert.equal(result.status, 'pending');
  assert.equal((await queue.read(USER)).pending.length, 1);

  supabase.rpc = (name, params) => { calls.push({ name, params }); return Promise.resolve(registered()(params)); };
  const drained = await queue.drain(USER);

  assert.equal(drained.outcome, 'confirmed');
  assert.equal(calls.at(-1).params.p_request_id, ID1);
  assert.equal((await queue.read(USER)).pending.length, 0);
});

test('a drain sends pending punches in order and stops at the first doubtful one', async () => {
  const { queue, calls, supabase } = await setup({ rpc: unknownTransport() });
  await queue.capture(USER, { type: 'entrada', location, timestamp: T1, requestId: ID1 });
  await queue.capture(USER, { type: 'salida', location, timestamp: T2, requestId: ID2 });
  assert.equal((await queue.read(USER)).pending.length, 2);

  supabase.rpc = (name, params) => { calls.push({ name, params }); return Promise.resolve(registered()(params)); };
  const before = calls.length;
  const drained = await queue.drain(USER);
  assert.equal(drained.outcome, 'confirmed');
  assert.deepEqual(calls.slice(before).map(call => call.params.p_request_id), [ID1, ID2]);
  assert.equal((await queue.read(USER)).pending.length, 0);

  const ID3 = '44444444-4444-4444-8444-444444444444';
  const T3 = '2026-01-02T09:00:00.000Z';
  supabase.rpc = unknownTransport();
  const captured = await queue.capture(USER, { type: 'entrada', location, timestamp: T3, requestId: ID3 });
  assert.equal(captured.status, 'pending');

  const doubtful = await queue.drain(USER);
  assert.equal(doubtful.outcome, 'unknown');
  assert.equal((await queue.read(USER)).pending.length, 1);
  assert.equal((await queue.read(USER)).pending[0].event.request_id, ID3);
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
