const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/utils/attendanceRequest.js'), 'utf8');
const deferred = () => {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
};
const flush = async () => {
    for (let i = 0; i < 100; i++) await Promise.resolve();
};
const settled = async promise => {
    let result;
    promise.then(value => { result = { value }; }, error => { result = { error }; });
    await flush();
    assert.ok(result, 'La operación no terminó tras el plazo simulado');
    return result;
};

async function harness() {
    let now = 0;
    let nextId = 0;
    const timers = new Map();
    const context = vm.createContext({
        AbortController, Date, performance: { now: () => now },
        setTimeout: (callback, delay) => {
            const id = ++nextId;
            timers.set(id, { callback, at: now + delay });
            return id;
        },
        clearTimeout: id => timers.delete(id),
    });
    const module = new vm.SourceTextModule(source, { context });
    await module.link(() => { throw new Error('Importación inesperada'); });
    await module.evaluate();
    return {
        api: module.namespace,
        tick: ms => {
            now += ms;
            for (const [id, timer] of timers) {
                if (timer.at <= now) {
                    timers.delete(id);
                    timer.callback();
                }
            }
        },
        elapse: ms => { now += ms; },
    };
}

function database(options = {}) {
    const calls = { reads: [], writes: [], built: 0 };
    const client = {
        auth: { getUser: () => options.auth ? options.auth() : { data: { user: { id: 'u1' } }, error: null } },
        from: table => {
            assert.equal(table, 'time_entries');
            return {
                select: columns => {
                    const filters = [];
                    const query = {
                        eq: (...args) => { filters.push(['eq', ...args]); return query; },
                        gte: (...args) => { filters.push(['gte', ...args]); return query; },
                        lt: (...args) => { filters.push(['lt', ...args]); return query; },
                        order: () => query,
                        limit: () => query,
                        abortSignal: signal => ({
                            then: (resolve, reject) => {
                                const read = { columns, filters, signal };
                                calls.reads.push(read);
                                return Promise.resolve().then(() => options.read
                                    ? options.read(read)
                                    : { data: options.latest || [], error: null }).then(resolve, reject);
                            },
                        }),
                    };
                    return query;
                },
                insert: entries => {
                    if (options.buildError) throw new Error('No se pudo preparar la petición');
                    calls.built++;
                    calls.entry = entries[0];
                    return {
                        abortSignal: signal => ({
                            then: (resolve, reject) => {
                                calls.writes.push(signal);
                                return Promise.resolve().then(() => options.write
                                    ? options.write()
                                    : { error: null, status: 201 }).then(resolve, reject);
                            },
                        }),
                    };
                },
            };
        },
    };
    return { client, calls };
}
const punch = (api, db, extra = {}) => api.submitOnlinePunch({
    supabase: db.client, type: 'entrada', duration: 50,
    locationData: { latitude: 40, longitude: -3, accuracy: 10, device_type: 'mobile' },
    ...extra,
});

test('la sesión y la recarga tienen un plazo y no devuelven un día vacío ante un error', async () => {
    const h = await harness();
    const auth = deferred();
    const db = database({ auth: () => auth.promise });
    const pending = h.api.loadDashboardEntries(db.client, 50);
    await flush();
    h.tick(50);
    assert.equal((await settled(pending)).error.message, 'TIMEOUT');
    auth.resolve({ data: { user: { id: 'u1' } }, error: null });
    await flush();
    assert.equal(db.calls.reads.length, 0);

    const previous = deferred();
    const db2 = database({ read: read => read.filters.some(f => f[0] === 'lt')
        ? previous.promise : { data: [], error: null } });
    const pending2 = h.api.loadDashboardEntries(db2.client, 50);
    await flush();
    assert.equal(db2.calls.reads.length, 2);
    h.tick(50);
    assert.equal((await settled(pending2)).error.message, 'TIMEOUT');
    assert.equal(db2.calls.reads[1].signal.aborted, true);
    previous.resolve({ data: [], error: null });
    await flush();
    assert.equal(db2.calls.writes.length, 0);
});

test('el último fichaje pendiente vence y nunca inicia el INSERT, aunque responda tarde', async () => {
    const h = await harness();
    const read = deferred();
    const db = database({ read: () => read.promise });
    const pending = punch(h.api, db);
    await flush();
    assert.equal(db.calls.reads.length, 1);
    h.tick(50);
    assert.equal((await settled(pending)).error.message, 'TIMEOUT');
    assert.equal(db.calls.reads[0].signal.aborted, true);
    read.resolve({ data: [], error: null });
    await flush();
    assert.equal(db.calls.built, 0);
    assert.equal(db.calls.writes.length, 0);
});

test('una sesión inválida o un error de lectura no preparan escrituras', async () => {
    const h = await harness();
    const noUser = database({ auth: () => ({ data: { user: null }, error: null }) });
    assert.ok((await settled(punch(h.api, noUser))).error);
    assert.equal(noUser.calls.built, 0);
    const badRead = database({ read: () => ({ data: null, error: { message: 'lectura fallida' } }) });
    assert.equal((await settled(punch(h.api, badRead))).error.message, 'lectura fallida');
    assert.equal(badRead.calls.built, 0);
});

test('P0001 y otros rechazos PostgreSQL estructurados no son éxito', async () => {
    const h = await harness();
    for (const code of ['P0001', '23505']) {
        const db = database({ write: () => ({
            status: 400, error: { code, message: 'rechazado', details: null, hint: null },
        }) });
        assert.equal((await settled(punch(h.api, db))).value.status, 'rejected');
        assert.equal(db.calls.writes.length, 1);
    }
});

test('errores de transporte, proxy y 204 transformado son resultados desconocidos', async () => {
    const h = await harness();
    const responses = [
        { status: 0, error: { message: 'sin red' } },
        { status: 502, error: { message: 'proxy' } },
        { status: 400, error: { code: 'P0001', message: 'incompleto' } },
        { status: 204, error: null },
        { status: 200, error: null },
    ];
    for (const response of responses) {
        const db = database({ write: () => response });
        assert.equal((await settled(punch(h.api, db))).value.status, 'unknown');
        assert.equal(db.calls.writes.length, 1);
    }
    const db = database({ write: () => Promise.reject(new Error('red')) });
    assert.equal((await settled(punch(h.api, db))).value.status, 'unknown');
});

test('el timeout de un INSERT no lo reintenta y una confirmación tardía se ignora', async () => {
    const h = await harness();
    const write = deferred();
    let latest = [];
    const db = database({ read: () => ({ data: latest, error: null }), write: () => write.promise });
    const pending = punch(h.api, db);
    await flush();
    assert.equal(db.calls.writes.length, 1);
    h.tick(50);
    const result = (await settled(pending)).value;
    assert.equal(result.status, 'unknown');
    assert.equal(db.calls.writes[0].aborted, true);
    write.resolve({ error: null, status: 201 });
    await flush();
    assert.equal(result.status, 'unknown');
    assert.equal(db.calls.writes.length, 1);

    latest = [{ entry_type: 'entrada' }];
    assert.equal((await settled(punch(h.api, db))).value.status, 'already-in');
    assert.equal(db.calls.reads.length, 2);
    assert.equal(db.calls.writes.length, 1);
});

test('un callback después del plazo no se acepta aunque el temporizador se retrase', async () => {
    const h = await harness();
    const write = deferred();
    const db = database({ write: () => write.promise });
    const pending = punch(h.api, db);
    await flush();
    h.elapse(51);
    write.resolve({ error: null, status: 201 });
    assert.equal((await settled(pending)).value.status, 'unknown');
    assert.equal(db.calls.writes[0].aborted, true);
});

test('solo el INSERT 201 confirmado devuelve éxito', async () => {
    const h = await harness();
    const db = database();
    assert.equal((await settled(punch(h.api, db))).value.status, 'confirmed');
    assert.equal(db.calls.reads.length, 1);
    assert.equal(db.calls.writes.length, 1);
    assert.equal(db.calls.entry.user_id, 'u1');
    assert.equal(db.calls.entry.latitude, 40);
    assert.equal(db.calls.entry.device_type, 'mobile');
    assert.ok(db.calls.reads[0].filters.some(f => f[0] === 'gte'));
});

test('la guardia fresca impide entradas y salidas consecutivas', async () => {
    const h = await harness();
    for (const [type, latest, expected] of [
        ['entrada', [{ entry_type: 'entrada' }], 'already-in'],
        ['salida', [{ entry_type: 'salida' }], 'already-out'],
        ['salida', [], 'already-out'],
    ]) {
        const db = database({ latest });
        assert.equal((await settled(punch(h.api, db, { type }))).value.status, expected);
        assert.equal(db.calls.reads.length, 1);
        assert.equal(db.calls.writes.length, 0);
    }
});

test('la salida correctiva verifica el último global y conserva su fecha y ausencia de GPS', async () => {
    const h = await harness();
    const db = database({ latest: [{ entry_type: 'entrada' }] });
    const timestamp = new Date('2025-01-05T22:59:59.999Z');
    const result = await settled(punch(h.api, db, {
        type: 'salida', customTimestamp: timestamp, locationData: {},
    }));
    assert.equal(result.value.status, 'confirmed');
    assert.equal(db.calls.entry.timestamp, timestamp.toISOString());
    assert.equal(db.calls.entry.entry_type, 'salida');
    assert.equal(db.calls.entry.latitude, undefined);
    assert.equal(db.calls.reads[0].filters.some(f => f[0] === 'gte'), false);
});

test('un error preparando el INSERT se comunica antes del envío, no como desconocido', async () => {
    const h = await harness();
    const db = database({ buildError: true });
    const result = await settled(punch(h.api, db));
    assert.equal(result.error.message, 'No se pudo preparar la petición');
    assert.equal(db.calls.writes.length, 0);
});
