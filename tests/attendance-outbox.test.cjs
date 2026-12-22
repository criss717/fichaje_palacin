const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/utils/attendanceOutbox.js'), 'utf8');
const moduleUnderTest = new vm.SourceTextModule(source);
const ready = moduleUnderTest.link(() => {
  throw new Error('The outbox must not import native dependencies');
}).then(() => moduleUnderTest.evaluate());

async function createOutbox(storage, scope = 'project-a') {
  await ready;
  return moduleUnderTest.namespace.createAttendanceOutbox(storage, { scope });
}

function memoryStorage() {
  const storage = {
    values: new Map(),
    writes: 0,
    getError: null,
    setError: null,
    async getItem(key) {
      if (this.getError) throw this.getError;
      return this.values.has(key) ? this.values.get(key) : null;
    },
    async setItem(key, value) {
      this.writes++;
      if (this.setError) throw this.setError;
      this.values.set(key, value);
    },
  };
  return storage;
}

const ids = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
];
const empty = () => ({ entries: [], latest: null });
const event = (request_id = ids[0], entry_type = 'entrada', timestamp = '2026-01-01T10:00:00.000Z', extra = {}) => ({
  request_id, entry_type, timestamp, latitude: 40.1, longitude: -3.2,
  accuracy: 10, gps_timeout: false, ...extra,
});
const row = (id, entry_type, timestamp, request_id = null, extra = {}) => ({
  id, entry_type, timestamp, request_id, ...extra,
});

async function verifiedOutbox(storage = memoryStorage(), scope = 'project-a', user = 'user-a') {
  const outbox = await createOutbox(storage, scope);
  await outbox.replaceSnapshot(user, empty());
  return { outbox, storage };
}

test('missing storage is unverified, distinct from a verified empty ledger', async () => {
  const outbox = await createOutbox(memoryStorage());
  assert.deepEqual(await outbox.read('user-a'), {
    version: 1, snapshot: null, confirmed: [], pending: [],
  });
  await assert.rejects(outbox.enqueue('user-a', event()), /verif/i);
  await outbox.replaceSnapshot('user-a', empty());
  assert.deepEqual((await outbox.read('user-a')).snapshot, empty());
  await outbox.enqueue('user-a', event());
  assert.equal((await outbox.read('user-a')).pending.length, 1);
});

test('project and account records are isolated, including delimiter-like names and restart', async () => {
  const storage = memoryStorage();
  const first = await createOutbox(storage, 'a:b');
  const second = await createOutbox(storage, 'a');
  await first.replaceSnapshot('c', empty());
  await first.replaceSnapshot('other', empty());
  await second.replaceSnapshot('b:c', empty());
  await first.enqueue('c', event());
  assert.equal((await first.read('c')).pending.length, 1);
  assert.equal((await first.read('other')).pending.length, 0);
  assert.equal((await second.read('b:c')).pending.length, 0);
  assert.equal(storage.values.size, 3);
  assert.deepEqual(await (await createOutbox(storage, 'a:b')).read('c'), await first.read('c'));
  await assert.rejects(first.read(''), /user|account/i);
  await assert.rejects(createOutbox(storage, ''), /scope/i);
});

test('snapshots are minimized, allow historical request_id null and trust latest rather than displayed rows', async () => {
  const storage = memoryStorage();
  const outbox = await createOutbox(storage);
  const earlier = row(10, 'salida', '2025-12-31T23:00:00Z', null, { user_id: 'private' });
  const displayed = row(11, 'entrada', '2026-01-02T10:00:00Z', ids[3], { latitude: 42 });
  const input = { entries: [displayed], latest: earlier, private: 'discard' };
  await outbox.replaceSnapshot('user-a', input);
  input.entries[0].timestamp = 'changed after persistence';
  const snapshot = (await outbox.read('user-a')).snapshot;
  assert.deepEqual(snapshot, {
    entries: [row(11, 'entrada', '2026-01-02T10:00:00Z', ids[3])],
    latest: row(10, 'salida', '2025-12-31T23:00:00Z'),
  });
  await outbox.enqueue('user-a', event());
  assert.equal((await outbox.read('user-a')).pending.length, 1);

  const other = await createOutbox(memoryStorage());
  await other.replaceSnapshot('user-a', {
    entries: [row(11, 'entrada', '2026-01-02T10:00:00Z', ids[3])], latest: null,
  });
  await other.enqueue('user-a', event());
  assert.equal((await other.read('user-a')).pending.length, 1);
});

test('rejects invalid snapshots, IDs and scopes without writing', async () => {
  const storage = memoryStorage();
  const outbox = await createOutbox(storage);
  const invalid = [
    {}, { entries: null, latest: null }, { entries: [], latest: {} },
    { entries: [row(null, 'entrada', '2026-01-01T10:00:00Z')], latest: null },
    { entries: [row(1, 'other', '2026-01-01T10:00:00Z')], latest: null },
    { entries: [row(1, 'entrada', 'not-a-time')], latest: null },
    { entries: [row(1, 'entrada', '2026-01-01T10:00:00Z', 'not-a-uuid')], latest: null },
    { entries: [{ id: 1, entry_type: 'entrada', timestamp: '2026-01-01T10:00:00Z' }], latest: null },
  ];
  for (const snapshot of invalid) await assert.rejects(outbox.replaceSnapshot('user-a', snapshot));
  assert.equal(storage.writes, 0);
  await assert.rejects(outbox.read(null), /user|account/i);
  await assert.rejects(createOutbox({}, 'project-a'), /storage/i);
});

test('validates captured RPC fields, UUIDs, real timestamps and GPS timeout rules', async () => {
  const { outbox, storage } = await verifiedOutbox();
  const base = event();
  const invalid = [
    { ...base, request_id: '11111111-1111-0111-8111-111111111111' },
    { ...base, request_id: '11111111-1111-4111-7111-111111111111' },
    { ...base, entry_type: 'entry' },
    { ...base, timestamp: 'not-a-time' },
    { ...base, timestamp: '2026-02-30T10:00:00Z' },
    { ...base, timestamp: '2026-01-01T10:00:00' },
    { ...base, latitude: NaN }, { ...base, longitude: Infinity },
    { ...base, latitude: 91 }, { ...base, longitude: -181 },
    { ...base, accuracy: -1 }, { ...base, accuracy: Infinity },
    { ...base, gps_timeout: true },
    { ...base, latitude: null, longitude: null, accuracy: null, gps_timeout: false },
    { ...base, gps_timeout: 'true' },
  ];
  const missing = { ...base };
  delete missing.accuracy;
  invalid.push(missing);
  const writes = storage.writes;
  for (const candidate of invalid) await assert.rejects(outbox.enqueue('user-a', candidate));
  assert.equal(storage.writes, writes);
  await outbox.enqueue('user-a', event(ids[0], 'entrada', '2026-01-01T11:00:00+01:00', {
    latitude: 0, longitude: 0, accuracy: null,
  }));
  await outbox.enqueue('user-a', event(ids[1], 'salida', '2026-01-01T10:00:00.000001Z', {
    latitude: null, longitude: null, accuracy: null, gps_timeout: true,
  }));
  assert.equal((await outbox.read('user-a')).pending.length, 2);
});

test('enforces alternation and strictly increasing instants from latest or last pending', async () => {
  const { outbox } = await verifiedOutbox();
  await assert.rejects(outbox.enqueue('user-a', event(ids[0], 'salida')), /entrada|alternat|previous/i);
  await outbox.enqueue('user-a', event());
  await assert.rejects(outbox.enqueue('user-a', event(ids[1], 'entrada', '2026-01-01T10:00:01Z')), /alternat|entrada/i);
  await assert.rejects(outbox.enqueue('user-a', event(ids[1], 'salida', '2026-01-01T11:00:00+01:00')), /time|timestamp/i);
  await assert.rejects(outbox.enqueue('user-a', event(ids[1], 'salida', '2026-01-01T09:59:59Z')), /time|timestamp/i);
  await outbox.enqueue('user-a', event(ids[1], 'salida', '2026-01-01T10:00:00.000001Z'));
  await outbox.enqueue('user-a', event(ids[2], 'entrada', '2026-01-01T10:00:00.000002Z'));
  assert.equal((await outbox.read('user-a')).pending.length, 3);

  const another = await createOutbox(memoryStorage());
  await another.replaceSnapshot('user-a', {
    entries: [], latest: row('server-last', 'entrada', '2026-01-01T10:00:00Z'),
  });
  await assert.rejects(another.enqueue('user-a', event(ids[1], 'entrada', '2026-01-01T10:01:00Z')), /alternat|entrada/i);
  await another.enqueue('user-a', event(ids[1], 'salida', '2026-01-01T10:01:00Z'));
});

test('retries are idempotent while changed captured payloads are refused', async () => {
  const { outbox, storage } = await verifiedOutbox();
  const original = event();
  await outbox.enqueue('user-a', original);
  const writes = storage.writes;
  await outbox.enqueue('user-a', { ...original });
  assert.equal(storage.writes, writes);
  await assert.rejects(outbox.enqueue('user-a', { ...original, latitude: 45 }), /request|payload/i);
  await assert.rejects(outbox.enqueue('user-a', { ...original, timestamp: '2026-01-01T10:05:00Z' }), /request|payload/i);
  const result = await outbox.read('user-a');
  assert.deepEqual(result.pending, [{ event: original, conflict: null }]);
  result.pending[0].event.timestamp = 'changed';
  assert.equal((await outbox.read('user-a')).pending[0].event.timestamp, original.timestamp);
});

test('captures arguments before waiting, strips extras and serializes instances and double taps', async () => {
  const storage = memoryStorage();
  const first = await createOutbox(storage);
  const second = await createOutbox(storage);
  await first.replaceSnapshot('user-a', empty());
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const originalGet = storage.getItem;
  let delay = true;
  storage.getItem = async function (key) {
    if (delay) { delay = false; await gate; }
    return originalGet.call(this, key);
  };
  const captured = event(ids[0], 'entrada', '2026-01-01T10:00:00Z', { private: 'discard' });
  const retry = { ...captured };
  const exit = event(ids[1], 'salida', '2026-01-01T10:01:00Z');
  const one = first.enqueue('user-a', captured);
  const duplicate = second.enqueue('user-a', retry);
  const two = second.enqueue('user-a', exit);
  captured.timestamp = '2030-01-01T10:00:00Z';
  captured.latitude = 80;
  exit.longitude = 99;
  release();
  await Promise.all([one, duplicate, two]);
  const pending = (await first.read('user-a')).pending;
  assert.deepEqual(pending, [
    { event: event(ids[0], 'entrada', '2026-01-01T10:00:00Z'), conflict: null },
    { event: event(ids[1], 'salida', '2026-01-01T10:01:00Z'), conflict: null },
  ]);
  assert.equal(storage.writes, 3); // snapshot and two distinct captured events
});

test('distinct concurrent double taps cannot both pass alternation', async () => {
  const { outbox, storage } = await verifiedOutbox();
  const second = await createOutbox(storage);
  const results = await Promise.allSettled([
    outbox.enqueue('user-a', event()),
    second.enqueue('user-a', event(ids[1], 'entrada', '2026-01-01T10:00:01Z')),
  ]);
  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected']);
  assert.match(results[1].reason.message, /alternat|entrada/i);
  await second.enqueue('user-a', event(ids[2], 'salida', '2026-01-01T10:01:00Z'));
  assert.equal((await outbox.read('user-a')).pending.length, 2);
});

test('snapshot arguments are captured before an earlier operation releases the lock', async () => {
  const { outbox, storage } = await verifiedOutbox();
  const originalGet = storage.getItem;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let delay = true;
  storage.getItem = async function (key) {
    if (delay) { delay = false; await gate; }
    return originalGet.call(this, key);
  };
  const earlierRead = outbox.read('user-a');
  const latest = row(10, 'salida', '2026-01-01T09:00:00Z');
  const input = { entries: [latest], latest };
  const replacement = outbox.replaceSnapshot('user-a', input);
  latest.timestamp = '2030-01-01T00:00:00Z';
  input.entries.push(row(11, 'entrada', '2030-01-02T00:00:00Z'));
  release();
  await Promise.all([earlierRead, replacement]);
  const expected = row(10, 'salida', '2026-01-01T09:00:00Z');
  assert.deepEqual((await outbox.read('user-a')).snapshot, { entries: [expected], latest: expected });
});

test('failed writes and reads do not report success, lose pending events or poison the lock', async () => {
  const { outbox, storage } = await verifiedOutbox();
  await outbox.enqueue('user-a', event());
  const originalBytes = [...storage.values.values()][0];
  storage.setError = new Error('disk full');
  await assert.rejects(outbox.acknowledge('user-a', ids[0], 101), /disk full/);
  assert.equal([...storage.values.values()][0], originalBytes);
  storage.setError = null;
  const restarted = await createOutbox(storage);
  assert.equal((await restarted.read('user-a')).pending.length, 1);
  storage.getError = new Error('unavailable');
  await assert.rejects(restarted.read('user-a'), /unavailable/);
  await assert.rejects(restarted.enqueue('user-a', event(ids[1], 'salida', '2026-01-01T10:01:00Z')), /unavailable/);
  storage.getError = null;
  await restarted.acknowledge('user-a', ids[0], 101);
  const state = await restarted.read('user-a');
  assert.deepEqual(state.pending, []);
  assert.deepEqual(state.confirmed, [row(101, 'entrada', '2026-01-01T10:00:00.000Z', ids[0])]);
});

test('acknowledges only the FIFO head, atomically retaining a minimal confirmed row', async () => {
  const { outbox } = await verifiedOutbox();
  await outbox.enqueue('user-a', event());
  await outbox.enqueue('user-a', event(ids[1], 'salida', '2026-01-01T10:01:00Z'));
  await assert.rejects(outbox.acknowledge('user-a', ids[1], 'server-2'), /head|fifo/i);
  await assert.rejects(outbox.acknowledge('user-a', ids[0], null), /id/i);
  assert.equal((await outbox.read('user-a')).pending.length, 2);
  await outbox.acknowledge('user-a', ids[0], 'server-1');
  const state = await outbox.read('user-a');
  assert.deepEqual(state.confirmed, [row('server-1', 'entrada', '2026-01-01T10:00:00.000Z', ids[0])]);
  assert.deepEqual(state.pending.map((item) => item.event.request_id), [ids[1]]);
  await assert.rejects(outbox.acknowledge('user-a', ids[0], 'server-1'), /head|fifo/i);
});

test('conflict remains at the FIFO head and cannot silently release dependent events', async () => {
  const { outbox, storage } = await verifiedOutbox();
  await outbox.enqueue('user-a', event());
  await outbox.enqueue('user-a', event(ids[1], 'salida', '2026-01-01T10:01:00Z'));
  await assert.rejects(outbox.markConflict('user-a', ids[1], 'SEQUENCE'), /head|fifo/i);
  await outbox.markConflict('user-a', ids[0], 'SEQUENCE');
  const writes = storage.writes;
  await outbox.markConflict('user-a', ids[0], 'SEQUENCE');
  assert.equal(storage.writes, writes);
  await assert.rejects(outbox.markConflict('user-a', ids[0], 'DIFFERENT'), /conflict/i);
  await assert.rejects(outbox.acknowledge('user-a', ids[0], 'server-1'), /conflict/i);
  await assert.rejects(outbox.acknowledge('user-a', ids[1], 'server-2'), /head|fifo/i);
  await assert.rejects(outbox.enqueue('user-a', event(ids[2], 'entrada', '2026-01-01T10:02:00Z')), /conflict/i);
  assert.equal(storage.writes, writes);
  await outbox.replaceSnapshot('user-a', empty());
  const state = await (await createOutbox(storage)).read('user-a');
  assert.deepEqual(state.pending.map((item) => item.conflict), ['SEQUENCE', null]);
  assert.deepEqual(state.pending.map((item) => item.event.request_id), [ids[0], ids[1]]);
});

test('snapshot replacement preserves pending items and acknowledges safely while unverified', async () => {
  const { outbox, storage } = await verifiedOutbox();
  await outbox.enqueue('user-a', event());
  await outbox.enqueue('user-a', event(ids[1], 'salida', '2026-01-01T10:01:00Z'));
  await outbox.replaceSnapshot('user-a', null);
  await assert.rejects(outbox.enqueue('user-a', event(ids[2], 'entrada', '2026-01-01T10:02:00Z')), /verif/i);
  await outbox.acknowledge('user-a', ids[0], 101);
  let state = await (await createOutbox(storage)).read('user-a');
  assert.equal(state.snapshot, null);
  assert.deepEqual(state.confirmed, [row(101, 'entrada', '2026-01-01T10:00:00.000Z', ids[0])]);
  assert.equal(state.pending.length, 1);
  await outbox.replaceSnapshot('user-a', { entries: [state.confirmed[0]], latest: state.confirmed[0] });
  state = await outbox.read('user-a');
  // Keep the newest acknowledged row as a high-water mark even if displayed.
  assert.deepEqual(state.confirmed, [row(101, 'entrada', '2026-01-01T10:00:00.000Z', ids[0])]);
  assert.equal(state.pending.length, 1);
  await outbox.enqueue('user-a', event(ids[2], 'entrada', '2026-01-01T10:02:00Z'));
  assert.equal((await outbox.read('user-a')).pending.length, 2);
});

test('a refreshed snapshot does not discard an item merely because the server displays it', async () => {
  const { outbox } = await verifiedOutbox();
  await outbox.enqueue('user-a', event());
  const serverRow = row('server-1', 'entrada', '2026-01-01T10:00:00.000Z', ids[0]);
  await outbox.replaceSnapshot('user-a', { entries: [serverRow], latest: serverRow });
  assert.equal((await outbox.read('user-a')).pending.length, 1);
  await outbox.enqueue('user-a', event());
  assert.equal((await outbox.read('user-a')).pending.length, 1);
  await outbox.acknowledge('user-a', ids[0], 'server-1');
  const state = await outbox.read('user-a');
  assert.deepEqual(state.pending, []);
  assert.deepEqual(state.snapshot.entries, [serverRow]);
  assert.deepEqual(state.confirmed, [serverRow]); // consumers deduplicate by request_id/id
});

test('older represented acknowledgements can be pruned while the high-water mark remains', async () => {
  const { outbox } = await verifiedOutbox();
  await outbox.enqueue('user-a', event());
  await outbox.acknowledge('user-a', ids[0], 'server-1');
  await outbox.enqueue('user-a', event(ids[1], 'salida', '2026-01-01T10:01:00Z'));
  await outbox.acknowledge('user-a', ids[1], 'server-2');
  const [first, second] = (await outbox.read('user-a')).confirmed;
  await outbox.replaceSnapshot('user-a', { entries: [first, second], latest: second });
  const state = await outbox.read('user-a');
  assert.deepEqual(state.confirmed, [second]);
  await outbox.enqueue('user-a', event()); // replay represented by the snapshot is still a no-op
  assert.deepEqual((await outbox.read('user-a')).pending, []);
});

test('a displayed acknowledgement stays authoritative when refreshed latest is null or older', async () => {
  for (const latest of [null, row('old', 'salida', '2025-12-31T23:00:00Z')]) {
    const { outbox } = await verifiedOutbox();
    await outbox.enqueue('user-a', event());
    await outbox.acknowledge('user-a', ids[0], 'server-1');
    const acknowledged = (await outbox.read('user-a')).confirmed[0];
    await outbox.replaceSnapshot('user-a', { entries: [acknowledged], latest });
    await assert.rejects(outbox.enqueue('user-a', event(ids[1], 'entrada', '2026-01-01T10:01:00Z')), /alternat|entrada/i);
    await outbox.enqueue('user-a', event(ids[1], 'salida', '2026-01-01T10:01:00Z'));
  }
});

test('a later snapshot cannot erase the most recent locally acknowledged punch', async () => {
  const { outbox } = await verifiedOutbox();
  await outbox.enqueue('user-a', event());
  await outbox.acknowledge('user-a', ids[0], 'server-1');
  const acknowledged = (await outbox.read('user-a')).confirmed[0];
  await outbox.replaceSnapshot('user-a', { entries: [acknowledged], latest: acknowledged });
  await outbox.replaceSnapshot('user-a', empty());
  await assert.rejects(outbox.enqueue('user-a', event(ids[1], 'entrada', '2026-01-01T10:01:00Z')), /alternat|entrada/i);
  await outbox.enqueue('user-a', event(ids[1], 'salida', '2026-01-01T10:01:00Z'));
});

test('an uncertain write is still surfaced, and retry recovers an already committed event', async () => {
  const { outbox, storage } = await verifiedOutbox();
  const setItem = storage.setItem;
  let throwAfterWrite = true;
  storage.setItem = async function (key, value) {
    await setItem.call(this, key, value);
    if (throwAfterWrite) { throwAfterWrite = false; throw new Error('uncertain write'); }
  };
  await assert.rejects(outbox.enqueue('user-a', event()), /uncertain write/);
  const restarted = await createOutbox(storage);
  assert.equal((await restarted.read('user-a')).pending.length, 1);
  const writes = storage.writes;
  await restarted.enqueue('user-a', event());
  assert.equal(storage.writes, writes);
  throwAfterWrite = true;
  await assert.rejects(restarted.acknowledge('user-a', ids[0], 101), /uncertain write/);
  const recovered = await (await createOutbox(storage)).read('user-a');
  assert.deepEqual(recovered.pending, []);
  assert.deepEqual(recovered.confirmed, [row(101, 'entrada', '2026-01-01T10:00:00.000Z', ids[0])]);
});

test('corrected acknowledged overlay preserves original replay and uses the corrected instant', async () => {
  const { outbox, storage } = await verifiedOutbox();
  const original = event();
  await outbox.enqueue('user-a', original);
  await outbox.acknowledge('user-a', ids[0], 'server-1');
  const corrected = row('server-1', 'entrada', '2026-01-01T09:00:00Z', ids[0]);
  await outbox.replaceSnapshot('user-a', { entries: [corrected], latest: corrected });
  const writes = storage.writes;
  await outbox.enqueue('user-a', original);
  assert.equal(storage.writes, writes);
  await assert.rejects(outbox.enqueue('user-a', { ...original, timestamp: corrected.timestamp }), /request|payload/i);
  assert.equal((await outbox.read('user-a')).confirmed[0].timestamp, original.timestamp);
  await outbox.enqueue('user-a', event(ids[1], 'salida', '2026-01-01T09:30:00Z'));
  assert.equal((await outbox.read('user-a')).pending.length, 1);
});

test('rotation retains only covered corrected receipt anchors without changing replay', async () => {
  const { outbox, storage } = await verifiedOutbox();
  const original = event();
  await outbox.enqueue('user-a', original);
  await outbox.acknowledge('user-a', ids[0], 'server-1');
  const corrected = row('server-1', 'entrada', '2026-01-01T09:00:00Z', ids[0]);
  await outbox.replaceSnapshot('user-a', { entries: [corrected], latest: corrected });
  const next = row('server-2', 'salida', '2026-01-01T09:30:00Z');
  await outbox.replaceSnapshot('user-a', { entries: [next], latest: next });
  let state = await (await createOutbox(storage)).read('user-a');
  assert.deepEqual(state.snapshot, { entries: [next, corrected], latest: next });
  assert.equal(state.confirmed[0].timestamp, original.timestamp);
  await outbox.replaceSnapshot('user-a', { entries: [next], latest: next });
  assert.equal((await outbox.read('user-a')).snapshot.entries.length, 2);
  const revised = { ...corrected, timestamp: '2026-01-01T08:30:00Z' };
  await outbox.replaceSnapshot('user-a', { entries: [revised, next], latest: next });
  assert.deepEqual((await outbox.read('user-a')).snapshot.entries, [revised, next]);
  const writes = storage.writes;
  await outbox.enqueue('user-a', original);
  assert.equal(storage.writes, writes);
  await assert.rejects(outbox.enqueue('user-a', { ...original, timestamp: corrected.timestamp }), /request|payload/i);
  await outbox.enqueue('user-a', event(ids[1], 'entrada', '2026-01-01T09:40:00Z'));
  state = await outbox.read('user-a');
  assert.equal(state.pending[0].event.request_id, ids[1]);
  await outbox.replaceSnapshot('user-a', empty());
  assert.deepEqual((await outbox.read('user-a')).snapshot, empty());
});

test('confirmed request IDs cannot be duplicated and confirmed overlays affect the next punch', async () => {
  const { outbox, storage } = await verifiedOutbox();
  const original = event();
  await outbox.enqueue('user-a', original);
  await outbox.acknowledge('user-a', ids[0], 'server-1');
  const writes = storage.writes;
  await outbox.enqueue('user-a', original);
  assert.equal(storage.writes, writes);
  await assert.rejects(outbox.enqueue('user-a', { ...original, timestamp: '2026-01-01T10:03:00Z' }), /request|payload/i);
  await assert.rejects(outbox.enqueue('user-a', event(ids[1], 'entrada', '2026-01-01T10:01:00Z')), /alternat|entrada/i);
  await outbox.enqueue('user-a', event(ids[1], 'salida', '2026-01-01T10:01:00Z'));
  assert.equal((await outbox.read('user-a')).pending.length, 1);
});

test('malformed, unsupported and inconsistent stored records are never overwritten', async () => {
  const invalidRecords = [
    '{not-json',
    JSON.stringify({ version: 2, snapshot: null, confirmed: [], pending: [] }),
    JSON.stringify({ version: 1, snapshot: {}, confirmed: [], pending: [] }),
    JSON.stringify({ version: 1, snapshot: null, confirmed: [], pending: [{ event: event(), conflict: null, extra: true }] }),
    JSON.stringify({ version: 1, snapshot: null, confirmed: [], pending: [{ event: event(), conflict: null }, { event: event(), conflict: null }] }),
    JSON.stringify({ version: 1, snapshot: null, confirmed: [row(1, 'entrada', '2026-01-01T10:00:00Z')], pending: [] }),
    JSON.stringify({ version: 1, snapshot: null, confirmed: [row(1, 'entrada', '2026-01-01T10:00:00Z', ids[0]), row(2, 'entrada', '2026-01-01T10:00:00Z', ids[0])], pending: [] }),
    JSON.stringify({ version: 1, snapshot: null, confirmed: [row(1, 'entrada', '2026-01-01T10:00:00Z', ids[0])], pending: [{ event: event(), conflict: null }] }),
    JSON.stringify({ version: 1, snapshot: null, confirmed: [], pending: [{ event: event(), conflict: null }, { event: event(ids[1], 'salida', '2026-01-01T10:01:00Z'), conflict: 'LATE' }] }),
  ];
  for (const raw of invalidRecords) {
    const { outbox, storage } = await verifiedOutbox();
    const key = [...storage.values.keys()][0];
    storage.values.set(key, raw);
    const writes = storage.writes;
    await assert.rejects(outbox.read('user-a'), /invalid|version/i);
    await assert.rejects(outbox.replaceSnapshot('user-a', empty()), /invalid|version/i);
    await assert.rejects(outbox.enqueue('user-a', event()), /invalid|version/i);
    await assert.rejects(outbox.acknowledge('user-a', ids[0], 101), /invalid|version/i);
    await assert.rejects(outbox.markConflict('user-a', ids[0], 'CONFLICT'), /invalid|version/i);
    assert.equal(storage.values.get(key), raw);
    assert.equal(storage.writes, writes);
  }
});

test('a sparse snapshot cannot overwrite an existing queue', async () => {
  const { outbox, storage } = await verifiedOutbox();
  const original = event();
  await outbox.enqueue('user-a', original);
  const bytes = [...storage.values.entries()];
  const writes = storage.writes;

  await assert.rejects(outbox.replaceSnapshot('user-a', { entries: new Array(1), latest: null }), /invalid/i);

  assert.deepEqual([...storage.values.entries()], bytes);
  assert.equal(storage.writes, writes);
  assert.deepEqual((await outbox.read('user-a')).pending, [{ event: original, conflict: null }]);
});
