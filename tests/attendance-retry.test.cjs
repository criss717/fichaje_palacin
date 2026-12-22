'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const babel = require('@babel/core');

const source = fs.readFileSync(path.join(__dirname, '../src/screens/UserDashboard.js'), 'utf8');
const compiled = babel.transformSync(source, {
    filename: 'UserDashboard.js',
    babelrc: false,
    configFile: false,
    plugins: ['@babel/plugin-transform-react-jsx', '@babel/plugin-transform-modules-commonjs'],
}).code;

const USER = 'user-a';
const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const location = { latitude: -34.6, longitude: -58.4, accuracy: 12 };

function memory() {
    const values = new Map();
    return {
        async getItem(key) { return values.has(key) ? values.get(key) : null; },
        async setItem(key, value) { values.set(key, value); },
    };
}

function clock() {
    let now = 0;
    let next = 0;
    const timers = new Map();
    return {
        setTimeout(callback, delay) {
            const id = ++next;
            timers.set(id, { callback, at: now + delay });
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
        advance(ms) {
            now += ms;
            for (const [id, timer] of [...timers]) {
                if (timer.at <= now && timers.has(id)) {
                    timers.delete(id);
                    timer.callback();
                }
            }
        },
        get size() { return timers.size; },
    };
}

function reactHarness() {
    const hooks = [];
    let cursor = 0;
    let effects = [];
    let component;
    let dirty = false;
    let mounted = false;
    let updatesAfterUnmount = 0;
    let tree;
    const React = {
        createElement(type, props, ...children) {
            return { type, props: { ...(props || {}), children } };
        },
        useState(initial) {
            const index = cursor++;
            if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial;
            return [hooks[index], value => {
                if (!mounted) updatesAfterUnmount += 1;
                const next = typeof value === 'function' ? value(hooks[index]) : value;
                if (!Object.is(next, hooks[index])) { hooks[index] = next; dirty = true; }
            }];
        },
        useRef(initial) {
            const index = cursor++;
            if (!(index in hooks)) hooks[index] = { current: initial };
            return hooks[index];
        },
        useEffect(effect, deps) {
            const index = cursor++;
            const previous = hooks[index];
            if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
                effects.push(() => {
                    previous?.cleanup?.();
                    hooks[index] = { deps, effect, cleanup: effect() };
                });
            }
        },
    };
    function render() {
        dirty = false;
        cursor = 0;
        effects = [];
        tree = component();
        for (const effect of effects) effect();
    }
    return {
        React,
        mount(value) { component = value; mounted = true; render(); },
        update() { dirty = true; },
        restartEffects() {
            for (const hook of hooks) {
                if (!hook?.effect) continue;
                hook.cleanup?.();
                hook.cleanup = hook.effect();
            }
        },
        unmount() {
            if (!mounted) return;
            mounted = false;
            dirty = false;
            for (const hook of hooks) hook?.cleanup?.();
        },
        async flush() {
            for (let i = 0; i < 400; i++) {
                if (dirty && mounted) render();
                await Promise.resolve();
            }
            if (dirty && mounted) render();
        },
        get updatesAfterUnmount() { return updatesAfterUnmount; },
        get tree() { return tree; },
    };
}

function text(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return '';
    if (typeof node !== 'object') return String(node);
    if (Array.isArray(node)) return node.map(text).join('');
    return text(node.props?.children);
}

function find(node, predicate) {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
        for (const item of node) {
            const found = find(item, predicate);
            if (found) return found;
        }
        return null;
    }
    return predicate(node) ? node : find(node.props?.children, predicate);
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

function rpcBuilder(execute) {
    return {
        abortSignal(signal) { this.signal = signal; return this; },
        then(resolve, reject) { return Promise.resolve().then(() => execute(this.signal)).then(resolve, reject); },
    };
}

async function dashboard({ seed = 2, readFails = false, useSdk = false, initialAppState = 'active', onlineOnMount = false } = {}) {
    const queueModule = await import('../src/utils/attendanceQueue.js');
    const retryModule = await import('../src/utils/attendanceRetry.js');
    const storage = memory();
    const calls = [];
    const rows = [];
    const rowsByUser = new Map([[USER, rows]]);
    let currentUser = USER;
    let online = false;
    let conflict = false;
    let staleReads = false;
    let nextRows = null;
    let previousOnly = false;
    let rpcOutcomes = [];
    const events = [];
    let nextRpcGate = null;
    let nextAuthGate = null;
    let nextSessionGate = null;
    let nextReadGate = null;
    const sdkFetchSignals = [];
    let locationGate = null;
    let reads = 0;
    let reminders = 0;
    const errors = [];
    const listeners = new Set();
    const realtime = new Set();
    const retiredRealtime = [];
    const timers = clock();
    let renderer;
    const client = {
        auth: { async getUser() {
            const owner = currentUser;
            const gate = nextAuthGate;
            nextAuthGate = null;
            if (gate) { gate.started = true; await gate.promise; }
            return { data: { user: { id: owner } }, error: null };
        } },
        from() {
            let prior = false;
            const query = {
                select() { return this; }, eq() { return this; }, gte() { return this; },
                lt() { prior = true; return this; }, order() { return this; }, limit() { return this; },
                abortSignal() { return this; },
                then(resolve) {
                    reads += 1;
                    const data = rowsByUser.get(currentUser) || [];
                    return Promise.resolve({ data: previousOnly ? (prior ? data.slice(-1) : []) : (prior ? [] : [...data]), error: null }).then(resolve);
                },
            };
            return query;
        },
        rpc(name, params) {
            return rpcBuilder(async signal => {
                const owner = currentUser;
                calls.push({ name, params, owner });
                events.push(`rpc:${params.p_request_id}`);
                const gate = nextRpcGate;
                nextRpcGate = null;
                if (gate) {
                    gate.signal = signal;
                    if (gate.ignoreAbort) {
                        await gate.promise; // A sent request may still return a confirmed result.
                    } else {
                        await new Promise((resolve, reject) => {
                            const aborted = () => { gate.aborted = true; reject(new Error('aborted')); };
                            if (signal?.aborted) { aborted(); return; }
                            signal?.addEventListener('abort', aborted, { once: true });
                            gate.promise.then(() => {
                                signal?.removeEventListener('abort', aborted);
                                resolve();
                            }, error => {
                                signal?.removeEventListener('abort', aborted);
                                reject(error);
                            });
                        });
                    }
                }
                const outcome = rpcOutcomes.shift();
                if (!online || outcome === 'unknown') throw new Error('network down');
                if (outcome === 'rejected') return { data: null, error: { code: '23514', message: 'rejected', details: null, hint: null }, status: 400 };
                if (conflict) return { data: null, error: { code: 'P0001', message: 'turno', details: null, hint: null }, status: 400 };
                const row = {
                    id: `server-${params.p_request_id}`,
                    request_id: params.p_request_id,
                    entry_type: params.p_entry_type,
                    timestamp: params.p_captured_at,
                };
                if (!rowsByUser.has(owner)) rowsByUser.set(owner, []);
                rowsByUser.get(owner).push(row);
                return { data: { status: 'registered', id: row.id, request_id: row.request_id }, error: null, status: 200 };
            });
        },
        channel() {
            return {
                on(_event, _config, callback) { this.callback = callback; realtime.add(callback); return this; },
                subscribe() { return this; },
            };
        },
        removeChannel(channel) { realtime.delete(channel.callback); retiredRealtime.push(channel.callback); },
    };
    const queue = queueModule.createAttendanceQueue({ storage, supabase: client });
    await queue.refresh(USER, { entries: [], latest: null });
    const first = new Date(Date.now() - 120000).toISOString();
    const second = new Date(Date.now() - 60000).toISOString();
    if (seed >= 1) await queue.capture(USER, { type: 'entrada', location, timestamp: first, requestId: ID1 });
    if (seed >= 2) await queue.capture(USER, { type: 'salida', location, timestamp: second, requestId: ID2 });
    calls.length = 0;

    if (useSdk) {
        const { createClient } = require('@supabase/supabase-js');
        const mockRpc = client.rpc.bind(client);
        const sdk = createClient('https://attendance.invalid', 'test-key', {
            auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
            global: { async fetch(_url, init) {
                sdkFetchSignals.push(init.signal ? init.signal.aborted : 'missing');
                if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
                const result = await mockRpc('attendance', JSON.parse(init.body)).abortSignal(init.signal);
                return new Response(JSON.stringify(result.error || result.data), {
                    status: result.status, headers: { 'Content-Type': 'application/json' },
                });
            } },
        });
        sdk.auth.getSession = async () => {
            const gate = nextSessionGate;
            nextSessionGate = null;
            if (gate) { gate.started = true; await gate.promise; }
            return { data: { session: null }, error: null };
        };
        client.rpc = sdk.rpc.bind(sdk);
    }

    online = onlineOnMount;
    const native = {
        View: 'View', Text: 'Text', TouchableOpacity: 'TouchableOpacity', Image: 'Image',
        ScrollView: 'ScrollView', StyleSheet: { create: value => value },
        AppState: {
            currentState: initialAppState,
            addEventListener(_name, listener) { listeners.add(listener); return { remove() { listeners.delete(listener); } }; },
        },
    };
    async function mount() {
        renderer = reactHarness();
        const modules = {
            react: renderer.React,
            'react-native': native,
            '../components/BackgroundBlur': 'BackgroundBlur',
            '../components/CustomAlert': 'CustomAlert',
            '../context/AuthContext': { useAuth: () => ({ user: { id: currentUser }, profile: {}, signOut() {} }) },
            '../config/supabase': { supabase: client },
            '../utils/helpers': { formatDate: () => 'fecha', formatTime: () => 'hora', isToday: () => !previousOnly },
            '../utils/notifications': {
                registerForPushNotificationsAsync: async () => {},
                scheduleClockOutReminder() { reminders += 1; },
                async cancelAllNotifications() { reminders += 1; },
            },
            '../utils/location': {
                async getCurrentLocation() { if (locationGate) await locationGate.promise; return location; },
                getLocationErrorMessage: value => value,
            },
            '@react-native-async-storage/async-storage': storage,
            '../utils/attendanceRequest': {
                async loadDashboardEntries() {
                    reads += 1;
                    events.push(`read:${currentUser}`);
                    const snapshot = nextRows || (staleReads ? [] : [...(rowsByUser.get(currentUser) || [])]);
                    nextRows = null;
                    const gate = nextReadGate;
                    nextReadGate = null;
                    if (gate) await gate.promise;
                    if (readFails) throw new Error('read offline');
                    return previousOnly ? { today: [], previous: snapshot.slice(-1) } : { today: snapshot, previous: [] };
                },
                async submitOnlinePunch() { throw new Error('unexpected online punch'); },
            },
            '../utils/attendanceQueue': queueModule,
            '../utils/attendanceRetry': retryModule,
            '../../assets/logoblanco.png': 'logo',
        };
        const exports = {};
        const context = vm.createContext({
            exports, module: { exports }, React: renderer.React,
            console: { log() {}, error: (...args) => errors.push(args) }, Date, AbortController,
            setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
            require(name) {
                if (Object.hasOwn(modules, name)) return modules[name];
                throw new Error(`Unexpected dashboard import: ${name}`);
            },
        });
        new vm.Script(compiled, { filename: 'UserDashboard.js' }).runInContext(context);
        renderer.mount(context.module.exports.default);
        await renderer.flush();
    }
    await mount();
    return {
        get renderer() { return renderer; },
        timers, queue, calls, rows, errors, events, sdkFetchSignals,
        get reads() { return reads; },
        get reminders() { return reminders; },
        get listenerCount() { return listeners.size; },
        get realtimeCount() { return realtime.size; },
        goOnline() { online = true; calls.length = 0; sdkFetchSignals.length = 0; },
        goOffline() { online = false; calls.length = 0; },
        setConflict(value) { conflict = value; },
        setRpcOutcomes(value) { rpcOutcomes = value; },
        setReadFails(value) { readFails = value; },
        setStaleReads(value) { staleReads = value; },
        setNextRows(value) { nextRows = value; },
        setPreviousOnly(value) { previousOnly = value; },
        blockNextRpc({ ignoreAbort = false } = {}) { nextRpcGate = { ...deferred(), ignoreAbort }; return nextRpcGate; },
        blockNextAuth() { nextAuthGate = deferred(); return nextAuthGate; },
        blockNextSession() { nextSessionGate = deferred(); return nextSessionGate; },
        blockNextRead() { nextReadGate = deferred(); return nextReadGate; },
        blockLocation() { locationGate = deferred(); return locationGate; },
        setAppState(state) {
            native.AppState.currentState = state;
            for (const listener of listeners) listener(state);
        },
        fireRealtime() { for (const listener of realtime) listener(); },
        fireRetiredRealtime() { for (const listener of retiredRealtime) listener(); },
        addRowFor(id, row) {
            if (!rowsByUser.has(id)) rowsByUser.set(id, []);
            rowsByUser.get(id).push(row);
        },
        switchUser(id) { currentUser = id; renderer.update(); },
        unmount() { renderer.unmount(); },
        mount,
        button(label) {
            return find(renderer.tree, node => node.type === 'TouchableOpacity' && text(node).includes(label));
        },
    };
}

test('S1: manual retry sends pending FIFO with original IDs after a successful load', async t => {
    const app = await dashboard();
    t.after(() => app.unmount());
    assert.match(text(app.renderer.tree), /2 fichajes sin confirmar/);
    app.goOnline();

    const retry = app.button('REINTENTAR SINCRONIZACIÓN');
    assert.ok(retry, 'the pending banner must expose a manual synchronization button');
    assert.equal(Boolean(retry.props.disabled), false);
    retry.props.onPress();
    await app.renderer.flush();

    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1, ID2]);
    assert.equal((await app.queue.read(USER)).pending.length, 0);
    assert.doesNotMatch(text(app.renderer.tree), /fichajes sin confirmar/);
    assert.equal(app.rows.length, 2);
});

test('S3: a button retry waiting in the SDK session still confirms after backgrounding', async t => {
    const app = await dashboard({ seed: 1, useSdk: true });
    const session = app.blockNextSession();
    t.after(() => { session.resolve(); app.unmount(); });
    app.goOnline();

    app.button('REINTENTAR SINCRONIZACIÓN').props.onPress();
    await app.renderer.flush();
    assert.equal(session.started, true);
    assert.equal(app.calls.length, 0);
    app.setAppState('background');
    session.resolve();
    await app.renderer.flush();

    assert.deepEqual(app.sdkFetchSignals, [false]);
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.equal((await app.queue.read(USER)).pending.length, 0);
    assert.equal(app.rows.length, 1);
    assert.equal(app.timers.size, 0);
});

test('S3: an explicit retry continues with the next FIFO head in the background', async t => {
    const app = await dashboard();
    const rpc = app.blockNextRpc();
    t.after(() => { rpc.resolve(); app.unmount(); });
    app.goOnline();
    app.button('REINTENTAR SINCRONIZACIÓN').props.onPress();
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    app.setAppState('background');
    assert.equal(rpc.signal.aborted, false);
    rpc.resolve();
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1, ID2]);
    assert.equal((await app.queue.read(USER)).pending.length, 0);
    assert.equal(app.rows.length, 2);
    assert.equal(app.timers.size, 0);
});

test('a normal punch is saved before its SDK session wait and continues in the background', async t => {
    const app = await dashboard({ seed: 0, useSdk: true });
    const session = app.blockNextSession();
    t.after(() => { session.resolve(); app.unmount(); });
    app.goOnline();
    app.button('FICHAR ENTRADA').props.onPress();
    await app.renderer.flush();
    assert.equal(session.started, true);
    const pending = (await app.queue.read(USER)).pending;
    assert.equal(pending.length, 1, 'capture must be durable before the POST');
    const requestId = pending[0].event.request_id;
    app.setAppState('background');
    session.resolve();
    await app.renderer.flush();
    assert.deepEqual(app.sdkFetchSignals, [false]);
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [requestId]);
    assert.equal((await app.queue.read(USER)).pending.length, 0);
    assert.equal(app.rows.length, 1);
});

for (const lifecycle of ['account switch', 'unmount']) {
    test(`a normal punch held in SDK session lookup does not POST after ${lifecycle}`, async t => {
        const app = await dashboard({ seed: 0, useSdk: true });
        const session = app.blockNextSession();
        t.after(() => { session.resolve(); app.unmount(); });
        app.goOnline();
        app.button('FICHAR ENTRADA').props.onPress();
        await app.renderer.flush();
        assert.equal(session.started, true);
        const pending = (await app.queue.read(USER)).pending;
        assert.equal(pending.length, 1, 'capture must be durable before the SDK session wait');
        const requestId = pending[0].event.request_id;
        app.setAppState('background');
        if (lifecycle === 'account switch') { app.switchUser('user-b'); await app.renderer.flush(); }
        else app.unmount();
        session.resolve();
        await app.renderer.flush();

        assert.equal(app.calls.length, 0, 'a stopped capture must not start a POST');
        assert.deepEqual(app.sdkFetchSignals, [true]);
        assert.deepEqual((await app.queue.read(USER)).pending, pending);
        assert.equal((await app.queue.read(USER)).pending[0].event.request_id, requestId);
        const other = await app.queue.read('user-b');
        assert.deepEqual(other.pending, []);
        assert.deepEqual(other.confirmed, []);
        assert.equal(app.renderer.updatesAfterUnmount, 0);
        if (lifecycle === 'account switch') {
            app.switchUser(USER);
            await app.renderer.flush();
            assert.equal(app.calls.length, 0, 'remounting in the background must not retry automatically');
            app.setAppState('active');
            await app.renderer.flush();
            assert.deepEqual(app.calls.map(call => call.params.p_request_id), [requestId]);
            assert.equal(app.calls[0].owner, USER);
            assert.equal((await app.queue.read(USER)).pending.length, 0);
        }
    });
}

test('restarting the same account effect cancels its old capture without losing the punch', async t => {
    const app = await dashboard({ seed: 0, useSdk: true });
    const session = app.blockNextSession();
    t.after(() => { session.resolve(); app.unmount(); });
    app.goOnline();
    app.button('FICHAR ENTRADA').props.onPress();
    await app.renderer.flush();
    const pending = (await app.queue.read(USER)).pending;
    assert.equal(session.started, true);
    assert.equal(pending.length, 1);
    app.setAppState('background');
    app.renderer.restartEffects();
    await app.renderer.flush();
    session.resolve();
    await app.renderer.flush();
    assert.deepEqual(app.sdkFetchSignals, [true]);
    assert.equal(app.calls.length, 0);
    assert.deepEqual((await app.queue.read(USER)).pending, pending);
    assert.equal(app.listenerCount, 1);
    assert.equal(app.realtimeCount, 1);
    app.setAppState('active');
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [pending[0].event.request_id]);
    assert.equal((await app.queue.read(USER)).pending.length, 0);
});

test('a new account capture does not inherit the previous capture cancellation', async t => {
    const app = await dashboard({ seed: 0, useSdk: true });
    const oldSession = app.blockNextSession();
    t.after(() => { oldSession.resolve(); app.unmount(); });
    app.goOnline();
    app.button('FICHAR ENTRADA').props.onPress();
    await app.renderer.flush();
    const oldPending = (await app.queue.read(USER)).pending;
    assert.equal(oldSession.started, true);
    assert.equal(oldPending.length, 1);
    app.switchUser('user-b');
    await app.renderer.flush();
    oldSession.resolve();
    await app.renderer.flush();
    assert.equal(app.calls.length, 0);

    app.goOnline();
    const newSession = app.blockNextSession();
    t.after(() => newSession.resolve());
    app.button('FICHAR ENTRADA').props.onPress();
    await app.renderer.flush();
    assert.equal(newSession.started, true);
    const newPending = (await app.queue.read('user-b')).pending;
    assert.equal(newPending.length, 1);
    newSession.resolve();
    await app.renderer.flush();
    assert.deepEqual(app.sdkFetchSignals, [false]);
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [newPending[0].event.request_id]);
    assert.equal(app.calls[0].owner, 'user-b');
    assert.deepEqual((await app.queue.read(USER)).pending, oldPending);
    assert.equal((await app.queue.read('user-b')).pending.length, 0);
});

test('S2: pending punches retry automatically while the app stays in the foreground', async t => {
    const app = await dashboard();
    t.after(() => app.unmount());
    assert.match(text(app.renderer.tree), /2 fichajes sin confirmar/);
    app.goOnline();

    app.timers.advance(15000);
    await app.renderer.flush();

    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1, ID2]);
    assert.equal((await app.queue.read(USER)).pending.length, 0);
    assert.doesNotMatch(text(app.renderer.tree), /fichajes sin confirmar/);
});

test('a background mount does not automatically POST until foreground resume', async t => {
    const app = await dashboard({ seed: 1, initialAppState: 'background', onlineOnMount: true });
    t.after(() => app.unmount());
    assert.equal(app.calls.length, 0);
    assert.equal(app.timers.size, 0);
    assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID1]);
    app.setAppState('active');
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.equal((await app.queue.read(USER)).pending.length, 0);
});

test('offline ticks keep pending without reloading; background stops polling and resume reloads', async t => {
    const app = await dashboard();
    t.after(() => app.unmount());
    app.goOffline();
    const reads = app.reads;
    const reminders = app.reminders;
    app.timers.advance(15000);
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.equal(app.reads, reads);
    assert.equal(app.reminders, reminders);
    assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID1, ID2]);

    app.setAppState('background');
    assert.equal(app.timers.size, 0);
    app.timers.advance(60000);
    await app.renderer.flush();
    assert.equal(app.calls.length, 1);
    app.goOnline();
    app.setAppState('active');
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1, ID2]);
    assert.equal(app.reads, reads + 1);
    assert.equal(app.reminders, reminders + 1);
    assert.equal(app.timers.size, 0);
    app.unmount();
    assert.equal(app.listenerCount, 0);
    assert.equal(app.realtimeCount, 0);
    assert.equal(app.timers.size, 0);
});

test('realtime arriving during a failed automatic retry still triggers a reload', async t => {
    const app = await dashboard();
    t.after(() => app.unmount());
    app.goOffline();
    const rpc = app.blockNextRpc();
    const reads = app.reads;
    app.timers.advance(15000);
    await app.renderer.flush();
    assert.equal(app.calls.length, 1);
    app.fireRealtime();
    assert.equal(app.reads, reads);
    rpc.resolve();
    await app.renderer.flush();
    assert.equal(app.reads, reads + 1);
    assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID1, ID2]);
    app.timers.advance(15000);
    await app.renderer.flush();
    assert.equal(app.reads, reads + 1, 'an ordinary offline tick must not reload');
});

test('a conflicted head requires review and is never resent by manual or automatic retry', async t => {
    const app = await dashboard();
    t.after(() => app.unmount());
    app.goOnline();
    app.setConflict(true);
    const retry = app.button('REINTENTAR SINCRONIZACIÓN');
    retry.props.onPress();
    await app.renderer.flush();
    const state = await app.queue.read(USER);
    assert.equal(state.pending[0].conflict, 'P0001');
    assert.deepEqual(state.pending.map(item => item.event.request_id), [ID1, ID2]);
    assert.match(text(app.renderer.tree), /requiere revisión/);
    assert.equal(app.button('REINTENTAR SINCRONIZACIÓN'), null);
    assert.equal(app.timers.size, 0);
    retry.props.onPress(); // Even a stale click cannot resend the conflict.
    app.timers.advance(60000);
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    app.setReadFails(true);
    app.fireRealtime();
    await app.renderer.flush();
    assert.ok(app.button('REINTENTAR CARGA'));
    app.setReadFails(false);
    app.button('REINTENTAR CARGA').props.onPress();
    await app.renderer.flush();
    assert.equal(app.button('REINTENTAR CARGA'), null);
    assert.match(text(app.renderer.tree), /requiere revisión/);
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
});

test('a background manual conflict remains queued and never sends the next head', async t => {
    const app = await dashboard();
    const rpc = app.blockNextRpc();
    t.after(() => { rpc.resolve(); app.unmount(); });
    app.goOnline();
    app.setConflict(true);
    const retry = app.button('REINTENTAR SINCRONIZACIÓN');
    retry.props.onPress();
    await app.renderer.flush();
    app.setAppState('background');
    assert.equal(rpc.signal.aborted, false);
    rpc.resolve();
    await app.renderer.flush();
    const pending = (await app.queue.read(USER)).pending;
    assert.deepEqual(pending.map(item => item.event.request_id), [ID1, ID2]);
    assert.equal(pending[0].conflict, 'P0001');
    retry.props.onPress();
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.equal(app.timers.size, 0);
});

test('a non-conflict rejection retains the FIFO head and does not send later entries', async t => {
    const app = await dashboard();
    t.after(() => app.unmount());
    app.goOnline();
    app.setRpcOutcomes(['rejected']);
    app.button('REINTENTAR SINCRONIZACIÓN').props.onPress();
    await app.renderer.flush();
    const pending = (await app.queue.read(USER)).pending;
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.deepEqual(pending.map(item => item.event.request_id), [ID1, ID2]);
    assert.equal(pending[0].conflict, null);
    assert.match(text(app.renderer.tree), /2 fichajes sin confirmar/);
    assert.equal(app.button('REINTENTAR SINCRONIZACIÓN').props.disabled, false);
});

test('empty queues do not poll, while resume and realtime still reload', async t => {
    const app = await dashboard({ seed: 0 });
    t.after(() => app.unmount());
    const reads = app.reads;
    assert.equal(app.timers.size, 0);
    app.timers.advance(60000);
    await app.renderer.flush();
    assert.equal(app.reads, reads);
    app.setAppState('background');
    app.setAppState('active');
    await app.renderer.flush();
    assert.equal(app.reads, reads + 1);
    app.fireRealtime();
    await app.renderer.flush();
    assert.equal(app.reads, reads + 2);
    assert.equal(app.calls.length, 0);
});

test('the existing load-error button syncs first and still reloads', async t => {
    const app = await dashboard({ readFails: true });
    t.after(() => app.unmount());
    assert.ok(app.button('REINTENTAR CARGA'));
    app.goOnline();
    app.setReadFails(false);
    app.events.length = 0;
    app.button('REINTENTAR CARGA').props.onPress();
    await app.renderer.flush();
    assert.deepEqual(app.events, [`rpc:${ID1}`, `rpc:${ID2}`, `read:${USER}`]);
    assert.equal(app.button('REINTENTAR CARGA'), null);
    assert.equal((await app.queue.read(USER)).pending.length, 0);
});

test('the load-error retry remains explicit through SDK session lookup in the background', async t => {
    const app = await dashboard({ readFails: true, useSdk: true });
    const session = app.blockNextSession();
    t.after(() => { session.resolve(); app.unmount(); });
    app.setReadFails(false);
    app.goOnline();
    app.button('REINTENTAR CARGA').props.onPress();
    await app.renderer.flush();
    assert.equal(session.started, true);
    app.setAppState('background');
    session.resolve();
    await app.renderer.flush();
    assert.deepEqual(app.sdkFetchSignals, [false, false]);
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1, ID2]);
    assert.equal((await app.queue.read(USER)).pending.length, 0);
    assert.equal(app.button('REINTENTAR CARGA'), null);
    assert.equal(app.timers.size, 0);
});

test('manual, timer, realtime and capture cannot overlap a retry or its refresh', async t => {
    const app = await dashboard({ seed: 1 });
    t.after(() => app.unmount());
    app.goOnline();
    const rpc = app.blockNextRpc();
    const read = app.blockNextRead();
    const retry = app.button('REINTENTAR SINCRONIZACIÓN');
    retry.props.onPress();
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.equal(app.button('FICHAR SALIDA').props.disabled, true);
    retry.props.onPress();
    app.button('FICHAR SALIDA').props.onPress();
    app.fireRealtime();
    app.timers.advance(30000);
    await app.renderer.flush();
    assert.equal(app.calls.length, 1);
    rpc.resolve();
    await app.renderer.flush();
    assert.match(text(app.renderer.tree), /1 fichaje sin confirmar/);
    assert.equal(app.button('FICHAR SALIDA').props.disabled, true);
    app.button('FICHAR SALIDA').props.onPress();
    assert.equal(app.calls.length, 1);
    read.resolve();
    await app.renderer.flush();
    assert.equal(app.calls.length, 1);
    assert.doesNotMatch(text(app.renderer.tree), /fichaje sin confirmar/);
    assert.equal(app.button('FICHAR ENTRADA').props.disabled, true);
    assert.equal(app.button('FICHAR SALIDA').props.disabled, false);
});

test('capture holding the GPS lock prevents timer/manual drain until capture completes', async t => {
    const app = await dashboard({ seed: 1 });
    t.after(() => app.unmount());
    const locationWait = app.blockLocation();
    const retry = app.button('REINTENTAR SINCRONIZACIÓN');
    app.button('FICHAR SALIDA').props.onPress();
    await app.renderer.flush();
    app.goOnline();
    app.timers.advance(15000);
    retry.props.onPress();
    await app.renderer.flush();
    assert.equal(app.calls.length, 0);
    locationWait.resolve();
    await app.renderer.flush();
    assert.equal(app.calls.length, 2);
    assert.equal(app.calls[0].params.p_request_id, ID1);
    assert.equal(app.calls[1].params.p_entry_type, 'salida');
    assert.notEqual(app.calls[1].params.p_request_id, ID1);
    assert.equal((await app.queue.read(USER)).pending.length, 0);
});

test('a manual request queued behind capture keeps its mode after background and realtime', async t => {
    const app = await dashboard({ seed: 1 });
    const gps = app.blockLocation();
    t.after(() => { gps.resolve(); app.unmount(); });
    const retry = app.button('REINTENTAR SINCRONIZACIÓN');
    app.goOnline();
    app.button('FICHAR SALIDA').props.onPress();
    await app.renderer.flush();
    retry.props.onPress();
    app.fireRealtime();
    app.setAppState('background');
    assert.equal(app.calls.length, 0);
    gps.reject(new Error('GPS unavailable'));
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.equal((await app.queue.read(USER)).pending.length, 0);
    assert.equal(app.timers.size, 0);
});

test('a manual request queued behind an automatic attempt survives its background cancellation', async t => {
    const app = await dashboard({ seed: 1 });
    const auth = app.blockNextAuth();
    t.after(() => { auth.resolve(); app.unmount(); });
    const retry = app.button('REINTENTAR SINCRONIZACIÓN');
    app.goOnline();
    app.timers.advance(10000);
    await app.renderer.flush();
    assert.equal(auth.started, true);
    retry.props.onPress();
    app.fireRealtime();
    app.setAppState('background');
    auth.resolve();
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.equal((await app.queue.read(USER)).pending.length, 0);
    assert.equal(app.timers.size, 0);
});

test('a manual request during an automatic reload remains queued for the background', async t => {
    const app = await dashboard({ seed: 1 });
    const rpc = app.blockNextRpc();
    const read = app.blockNextRead();
    t.after(() => { rpc.resolve(); read.resolve(); app.unmount(); });
    const retry = app.button('REINTENTAR SINCRONIZACIÓN');
    app.goOffline();
    app.timers.advance(10000);
    await app.renderer.flush();
    app.fireRealtime();
    rpc.resolve();
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    app.goOnline();
    retry.props.onPress();
    app.setAppState('background');
    read.resolve();
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.equal((await app.queue.read(USER)).pending.length, 0);
    assert.equal(app.rows.length, 1);
    assert.equal(app.timers.size, 0);
});

for (const lifecycle of ['account switch', 'unmount']) {
    test(`a manual request queued behind capture is discarded on ${lifecycle}`, async t => {
        const app = await dashboard({ seed: 1 });
        const gps = app.blockLocation();
        t.after(() => { gps.resolve(); app.unmount(); });
        const retry = app.button('REINTENTAR SINCRONIZACIÓN');
        app.goOnline();
        app.button('FICHAR SALIDA').props.onPress();
        await app.renderer.flush();
        retry.props.onPress();
        app.setAppState('background');
        if (lifecycle === 'account switch') { app.switchUser('user-b'); await app.renderer.flush(); }
        else app.unmount();
        gps.reject(new Error('GPS unavailable'));
        await app.renderer.flush();
        assert.equal(app.calls.length, 0);
        assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID1]);
        assert.equal(app.renderer.updatesAfterUnmount, 0);
        assert.equal(app.timers.size, 0);
    });
}

test('a queued resume and realtime reload stay automatic after backgrounding behind capture', async t => {
    const app = await dashboard({ seed: 1 });
    const gps = app.blockLocation();
    t.after(() => { gps.resolve(); app.unmount(); });
    app.goOnline();
    app.button('FICHAR SALIDA').props.onPress();
    await app.renderer.flush();
    app.setAppState('background');
    app.setAppState('active');
    app.fireRealtime();
    app.setAppState('background');
    gps.reject(new Error('GPS unavailable'));
    await app.renderer.flush();
    assert.equal(app.calls.length, 0);
    assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID1]);
    assert.equal(app.timers.size, 0);
    app.setAppState('active');
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
});

test('backgrounding an in-flight automatic retry stops before the next FIFO head', async t => {
    const app = await dashboard();
    t.after(() => app.unmount());
    app.goOnline();
    const rpc = app.blockNextRpc({ ignoreAbort: true });
    app.timers.advance(10000);
    await app.renderer.flush();
    app.setAppState('background');
    assert.equal(rpc.signal.aborted, true);
    rpc.resolve();
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID2]);
    assert.equal(app.timers.size, 0);
    app.setAppState('active');
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1, ID2]);
});

test('background and resume cannot revive an old automatic attempt or send its next FIFO head', async t => {
    const app = await dashboard();
    t.after(() => app.unmount());
    app.goOnline();
    const rpc = app.blockNextRpc({ ignoreAbort: true });
    app.timers.advance(10000);
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    app.setAppState('background');
    app.setAppState('active');
    assert.equal(rpc.signal.aborted, true);
    rpc.resolve();
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID2]);
    app.timers.advance(10000);
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1, ID2]);
    assert.equal((await app.queue.read(USER)).pending.length, 0);
});

test('an account switch during RPC never applies old results or sends the next old head', async t => {
    const app = await dashboard();
    t.after(() => app.unmount());
    app.goOnline();
    const rpc = app.blockNextRpc({ ignoreAbort: true });
    app.button('REINTENTAR SINCRONIZACIÓN').props.onPress();
    await app.renderer.flush();
    app.switchUser('user-b');
    await app.renderer.flush();
    assert.doesNotMatch(text(app.renderer.tree), /fichajes sin confirmar/);
    rpc.resolve();
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID2]);
    assert.match(text(app.renderer.tree), /No hay registros para hoy/);
    assert.equal(app.timers.size, 0);
});

test('a newer realtime load wins over a delayed older load', async t => {
    const app = await dashboard({ seed: 0 });
    t.after(() => app.unmount());
    const older = app.blockNextRead();
    app.fireRealtime();
    await app.renderer.flush();
    app.rows.push({ id: 'later', entry_type: 'entrada', timestamp: new Date().toISOString(), request_id: null });
    app.fireRealtime();
    await app.renderer.flush();
    assert.match(text(app.renderer.tree), /Entrada/);
    const reminders = app.reminders;
    older.resolve();
    await app.renderer.flush();
    assert.match(text(app.renderer.tree), /Entrada/);
    assert.equal(app.reminders, reminders);
});

test('a partially successful retry keeps the uncertain FIFO head with the same ID', async t => {
    const app = await dashboard();
    t.after(() => app.unmount());
    app.goOnline();
    app.setRpcOutcomes(['confirmed', 'unknown']);
    const reads = app.reads;
    app.button('REINTENTAR SINCRONIZACIÓN').props.onPress();
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1, ID2]);
    assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID2]);
    assert.match(text(app.renderer.tree), /1 fichaje sin confirmar/);
    assert.equal(app.reads, reads + 1);
    app.button('REINTENTAR SINCRONIZACIÓN').props.onPress();
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1, ID2, ID2]);
    assert.equal((await app.queue.read(USER)).pending.length, 0);
});

test('polling waits for its bounded interval and cleanup cancels a pending timer', async () => {
    const app = await dashboard();
    app.goOnline();
    app.timers.advance(9999);
    await app.renderer.flush();
    assert.equal(app.calls.length, 0);
    assert.equal(app.timers.size, 1);
    app.unmount();
    assert.equal(app.listenerCount, 0);
    assert.equal(app.realtimeCount, 0);
    assert.equal(app.timers.size, 0);
    app.timers.advance(60000);
    assert.equal(app.calls.length, 0);
});

test('an account switch while GPS is pending never captures or alerts for the old account', async t => {
    const app = await dashboard({ seed: 1 });
    t.after(() => app.unmount());
    const gps = app.blockLocation();
    app.goOnline();
    app.button('FICHAR SALIDA').props.onPress();
    await app.renderer.flush();
    app.switchUser('user-b');
    await app.renderer.flush();
    gps.resolve();
    await app.renderer.flush();
    assert.equal(app.calls.length, 0);
    assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID1]);
    assert.match(text(app.renderer.tree), /No hay registros para hoy/);
    const alert = find(app.renderer.tree, node => node.type === 'CustomAlert');
    assert.equal(alert.props.visible, false);
});

test('an old account realtime response cannot overwrite the new account', async t => {
    const app = await dashboard({ seed: 0 });
    t.after(() => app.unmount());
    app.rows.push({ id: 'old', entry_type: 'entrada', timestamp: new Date().toISOString(), request_id: null });
    const oldRead = app.blockNextRead();
    app.fireRealtime();
    await app.renderer.flush();
    app.switchUser('user-b');
    await app.renderer.flush();
    assert.match(text(app.renderer.tree), /No hay registros para hoy/);
    const reminders = app.reminders;
    oldRead.resolve();
    await app.renderer.flush();
    assert.match(text(app.renderer.tree), /No hay registros para hoy/);
    assert.equal(app.reminders, reminders);
});

test('a late callback from an old account cannot invalidate the new account load', async t => {
    const app = await dashboard({ seed: 0 });
    t.after(() => app.unmount());
    app.switchUser('user-b');
    await app.renderer.flush();
    app.addRowFor('user-b', { id: 'new', entry_type: 'entrada', timestamp: new Date().toISOString(), request_id: null });
    const newRead = app.blockNextRead();
    app.fireRealtime();
    await app.renderer.flush();
    app.fireRetiredRealtime();
    await app.renderer.flush();
    newRead.resolve();
    await app.renderer.flush();
    assert.match(text(app.renderer.tree), /Entrada/);
    assert.equal(app.button('FICHAR ENTRADA').props.disabled, true);
});

for (const lifecycle of ['background', 'account switch', 'unmount']) {
    test(`a retry held in auth does not POST after ${lifecycle}`, async t => {
        const app = await dashboard();
        const auth = app.blockNextAuth();
        t.after(() => { auth.resolve(); app.unmount(); });
        app.goOnline();
        if (lifecycle === 'background') app.timers.advance(10000);
        else app.button('REINTENTAR SINCRONIZACIÓN').props.onPress();
        await app.renderer.flush();
        assert.equal(auth.started, true);
        assert.equal(app.calls.length, 0);
        const oldRenderer = app.renderer;
        if (lifecycle === 'background') app.setAppState('background');
        else if (lifecycle === 'account switch') { app.switchUser('user-b'); await app.renderer.flush(); }
        else app.unmount();
        auth.resolve();
        await app.renderer.flush();
        await oldRenderer.flush();

        assert.equal(app.calls.length, 0, 'auth completion must not start a POST for an inactive retry');
        assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID1, ID2]);
        assert.equal(oldRenderer.updatesAfterUnmount, 0);
        if (lifecycle === 'background') {
            assert.equal(app.timers.size, 0);
            app.setAppState('active');
            await app.renderer.flush();
            assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1, ID2]);
        }
    });
}

for (const lifecycle of ['account switch', 'unmount']) {
    test(`a background manual SDK session wait is canceled on ${lifecycle}`, async t => {
        const app = await dashboard({ seed: 1, useSdk: true });
        const session = app.blockNextSession();
        t.after(() => { session.resolve(); app.unmount(); });
        app.goOnline();
        app.button('REINTENTAR SINCRONIZACIÓN').props.onPress();
        await app.renderer.flush();
        assert.equal(session.started, true);
        app.setAppState('background');
        if (lifecycle === 'account switch') { app.switchUser('user-b'); await app.renderer.flush(); }
        else app.unmount();
        session.resolve();
        await app.renderer.flush();
        assert.deepEqual(app.sdkFetchSignals, [true]);
        assert.equal(app.calls.length, 0);
        assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID1]);
        assert.equal(app.renderer.updatesAfterUnmount, 0);
        assert.equal(app.timers.size, 0);
    });
}

for (const lifecycle of ['background then resume', 'effect stop']) {
    test(`real SDK session wait cannot POST after ${lifecycle}`, async t => {
        const { createClient } = require('@supabase/supabase-js');
        const { createAttendanceQueue, ATTENDANCE_QUEUE_SCOPE } = await import('../src/utils/attendanceQueue.js');
        const { createAttendanceOutbox } = await import('../src/utils/attendanceOutbox.js');
        const { createAttendanceRetry } = await import('../src/utils/attendanceRetry.js');
        const storage = memory();
        const outbox = createAttendanceOutbox(storage, { scope: ATTENDANCE_QUEUE_SCOPE });
        await outbox.replaceSnapshot(USER, { entries: [], latest: null });
        await outbox.enqueue(USER, {
            request_id: ID1, entry_type: 'entrada', timestamp: '2026-01-01T10:00:00.000Z',
            ...location, gps_timeout: false,
        });
        const session = deferred();
        const sessionEntered = deferred();
        const fetchSignals = [];
        const posts = [];
        const client = createClient('https://attendance.invalid', 'test-key', {
            auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
            global: { async fetch(_url, init) {
                fetchSignals.push(init.signal?.aborted === true);
                // A real fetch with an already-aborted signal rejects without a network POST.
                if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
                const params = JSON.parse(init.body);
                posts.push(params);
                return new Response(JSON.stringify({ status: 'registered', id: 'server-id', request_id: params.p_request_id }), {
                    status: 200, headers: { 'Content-Type': 'application/json' },
                });
            } },
        });
        client.auth.getUser = async () => ({ data: { user: { id: USER } }, error: null });
        client.auth.getSession = async () => {
            sessionEntered.resolve();
            await session.promise;
            return { data: { session: null }, error: null };
        };
        const queue = createAttendanceQueue({ storage, supabase: client });
        const timers = clock();
        let current = true;
        const retry = createAttendanceRetry({
            userId: USER, queue, active: true, isCurrent: () => current,
            refresh: async () => {}, onPending: () => {}, onBusy: () => {}, onError: () => {},
            setTimer: timers.setTimeout, cancelTimer: timers.clearTimeout,
        });
        t.after(() => { session.resolve(); retry.stop(); });

        const attempt = retry.retry();
        await sessionEntered.promise; // SDK fetchWithAuth is waiting after verifiedUser.
        if (lifecycle === 'background then resume') {
            retry.setActive(false);
            retry.setActive(true);
        } else {
            current = false;
            retry.stop();
        }
        session.resolve();
        await attempt;
        assert.deepEqual(posts, [], 'canceled SDK session work must not produce a network POST');
        assert.deepEqual(fetchSignals, [true], 'the actual SDK fetch must receive the already-aborted signal');
        assert.deepEqual((await queue.read(USER)).pending.map(item => item.event.request_id), [ID1]);

        if (lifecycle === 'background then resume') {
            await retry.retry();
            assert.deepEqual(posts.map(params => params.p_request_id), [ID1]);
            assert.equal((await queue.read(USER)).pending.length, 0);
        }
    });
}

test('a timed-out transport is aborted before capture can reuse the shared lock', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const app = await dashboard({ seed: 1 });
    t.after(() => app.unmount());
    app.goOnline();
    const rpc = app.blockNextRpc();
    app.button('REINTENTAR SINCRONIZACIÓN').props.onPress();
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.equal(rpc.signal.aborted, false);
    t.mock.timers.tick(8000);
    await app.renderer.flush();
    assert.equal(rpc.aborted, true);
    assert.equal(rpc.signal.aborted, true);
    assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID1]);

    app.button('FICHAR SALIDA').props.onPress();
    await app.renderer.flush();
    assert.equal(app.calls.length, 3);
    assert.equal(app.calls[1].params.p_request_id, ID1);
    assert.equal(app.calls[2].params.p_entry_type, 'salida');
    assert.notEqual(app.calls[2].params.p_request_id, ID1);
    assert.equal((await app.queue.read(USER)).pending.length, 0);
});

test('a manual retry in the background still obeys the network deadline', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const app = await dashboard({ seed: 1 });
    const rpc = app.blockNextRpc();
    t.after(() => { rpc.resolve(); app.unmount(); });
    app.goOnline();
    app.button('REINTENTAR SINCRONIZACIÓN').props.onPress();
    await app.renderer.flush();
    app.setAppState('background');
    assert.equal(rpc.signal.aborted, false);
    t.mock.timers.tick(8000);
    await app.renderer.flush();
    assert.equal(rpc.signal.aborted, true);
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID1]);
    assert.equal(app.timers.size, 0);
});

test('a background manual retry with an unknown result keeps the same FIFO head', async t => {
    const app = await dashboard();
    t.after(() => app.unmount());
    app.goOnline();
    app.setRpcOutcomes(['unknown']);
    const rpc = app.blockNextRpc();
    app.button('REINTENTAR SINCRONIZACIÓN').props.onPress();
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    app.setAppState('background');
    assert.equal(rpc.signal.aborted, false);
    rpc.resolve();
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID1, ID2]);
    assert.equal(app.timers.size, 0);
});

test('backdated latest confirmed row recovers on retry without resending', async t => {
    const app = await dashboard({ seed: 2 });
    t.after(() => app.unmount());
    app.goOnline();
    app.button('REINTENTAR SINCRONIZACIÓN').props.onPress();
    await app.renderer.flush();
    const calls = app.calls.length;
    const original = app.rows[1].timestamp;
    const corrected = new Date(Date.parse(original) - 30000).toISOString();
    app.rows[1].timestamp = corrected;
    app.setReadFails(true);
    app.fireRealtime();
    await app.renderer.flush();
    assert.ok(app.button('REINTENTAR CARGA'));
    app.setReadFails(false);
    app.button('REINTENTAR CARGA').props.onPress();
    await app.renderer.flush();
    const state = await app.queue.read(USER);
    assert.equal(state.snapshot.latest.timestamp, corrected);
    assert.equal(state.confirmed.at(-1).timestamp, original);
    app.fireRealtime();
    await app.renderer.flush();
    assert.equal((await app.queue.read(USER)).snapshot.latest.timestamp, corrected);
    assert.equal(app.calls.length, calls);
    assert.equal(app.button('FICHAR ENTRADA').props.disabled, false);
    assert.equal(app.button('FICHAR SALIDA').props.disabled, true);
});

test('backdated latest legacy row recovers after remount from persisted snapshot', async t => {
    const app = await dashboard({ seed: 0 });
    t.after(() => app.unmount());
    const now = Date.now();
    app.rows.push({ id: 'legacy-in', request_id: null, entry_type: 'entrada', timestamp: new Date(now - 120000).toISOString() });
    app.rows.push({ id: 'legacy-out', request_id: null, entry_type: 'salida', timestamp: new Date(now - 60000).toISOString() });
    app.fireRealtime();
    await app.renderer.flush();
    app.unmount();
    app.rows[1].timestamp = new Date(now - 90000).toISOString();
    app.setReadFails(true);
    await app.mount();
    assert.ok(app.button('REINTENTAR CARGA'));
    app.setReadFails(false);
    app.button('REINTENTAR CARGA').props.onPress();
    await app.renderer.flush();
    assert.equal((await app.queue.read(USER)).snapshot.latest.timestamp, app.rows[1].timestamp);
    assert.equal(app.calls.length, 0);
    assert.equal(app.button('FICHAR ENTRADA').props.disabled, false);
    assert.equal(app.button('FICHAR SALIDA').props.disabled, true);
});

test('backdated latest prior-day fallback with null request ID recovers on remount', async t => {
    const app = await dashboard({ seed: 0 });
    t.after(() => app.unmount());
    app.setPreviousOnly(true);
    app.rows.push({ id: 'legacy-exit', request_id: null, entry_type: 'salida', timestamp: new Date(Date.now() - 60000).toISOString() });
    app.fireRealtime();
    await app.renderer.flush();
    app.unmount();
    app.rows[0].timestamp = new Date(Date.now() - 90000).toISOString();
    await app.mount();
    assert.equal((await app.queue.read(USER)).snapshot.latest.timestamp, app.rows[0].timestamp);
    assert.equal(app.button('FICHAR ENTRADA').props.disabled, false);
    assert.equal(app.button('FICHAR SALIDA').props.disabled, true);
    assert.equal(app.calls.length, 0);
});

test('same-ID stale rollback cannot displace a forward edit', async t => {
    const app = await dashboard({ seed: 0 });
    t.after(() => app.unmount());
    app.rows.push({ id: 'exit', request_id: null, entry_type: 'salida', timestamp: '2026-01-01T18:00:00Z' });
    app.fireRealtime(); await app.renderer.flush();
    app.rows[0].timestamp = '2026-01-01T18:10:00Z';
    app.fireRealtime(); await app.renderer.flush();
    const before = await app.queue.read(USER);
    const calls = app.calls.length, reads = app.reads;
    app.setNextRows([{ ...app.rows[0], timestamp: '2026-01-01T18:00:00Z' }]);
    app.fireRealtime(); await app.renderer.flush();
    assert.deepEqual(await app.queue.read(USER), before);
    assert.equal(app.button('REINTENTAR CARGA'), null);
    assert.equal(app.button('FICHAR ENTRADA').props.disabled, false);
    assert.equal(app.calls.length, calls);
    assert.equal(app.reads - reads, 2);
});

test('latest exit may move later and back before a new entry, then be edited as an older exit', async t => {
    const app = await dashboard({ seed: 0 });
    t.after(() => app.unmount());
    app.rows.push({ id: 'initial', request_id: null, entry_type: 'entrada', timestamp: '2026-01-01T08:00:00Z' });
    app.fireRealtime();
    await app.renderer.flush();
    app.goOnline();
    assert.equal((await app.queue.capture(USER, { type: 'salida', location, timestamp: '2026-01-01T10:00:00Z', requestId: ID1 })).status, 'confirmed');
    app.fireRealtime();
    await app.renderer.flush();
    app.rows[1].timestamp = '2026-01-01T10:30:00Z';
    app.fireRealtime();
    await app.renderer.flush();
    assert.equal((await app.queue.read(USER)).snapshot.latest.timestamp, '2026-01-01T10:30:00Z');
    app.rows[1].timestamp = '2026-01-01T10:00:00Z';
    app.fireRealtime();
    await app.renderer.flush();
    assert.equal(app.button('REINTENTAR CARGA'), null);
    assert.equal((await app.queue.read(USER)).snapshot.latest.timestamp, '2026-01-01T10:00:00Z');
    assert.equal(app.button('FICHAR ENTRADA').props.disabled, false);
    assert.equal(app.button('FICHAR SALIDA').props.disabled, true);
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.deepEqual((await app.queue.read(USER)).pending, []);
    app.rows.push({ id: 'later', request_id: null, entry_type: 'entrada', timestamp: '2026-01-01T11:00:00Z' });
    app.fireRealtime();
    await app.renderer.flush();
    app.rows[1].timestamp = '2026-01-01T09:00:00Z';
    app.fireRealtime();
    await app.renderer.flush();
    assert.equal(app.button('REINTENTAR CARGA'), null);
    assert.equal((await app.queue.read(USER)).snapshot.latest.timestamp, '2026-01-01T11:00:00Z');
    assert.equal(app.button('FICHAR ENTRADA').props.disabled, true);
    assert.equal(app.button('FICHAR SALIDA').props.disabled, false);
});

test('rotated prior-only view retains a corrected acknowledged exit across remount', async t => {
    const app = await dashboard({ seed: 0 });
    t.after(() => app.unmount());
    const day = '2026-01-01T';
    app.rows.push({ id: 'initial', request_id: null, entry_type: 'entrada', timestamp: `${day}16:00:00Z` });
    app.fireRealtime();
    await app.renderer.flush();
    app.goOnline();
    assert.equal((await app.queue.capture(USER, { type: 'salida', location, timestamp: `${day}18:00:00Z`, requestId: ID1 })).status, 'confirmed');
    app.fireRealtime();
    await app.renderer.flush();
    app.rows[1].timestamp = `${day}17:00:00Z`;
    app.fireRealtime();
    await app.renderer.flush();
    assert.equal((await app.queue.read(USER)).snapshot.latest.timestamp, `${day}17:00:00Z`);
    app.rows.push({ id: 'later-entry', request_id: null, entry_type: 'entrada', timestamp: `${day}19:00:00Z` });
    app.fireRealtime();
    await app.renderer.flush();
    app.rows[2].timestamp = `${day}17:30:00Z`;
    app.fireRealtime();
    await app.renderer.flush();
    assert.equal((await app.queue.read(USER)).snapshot.latest.timestamp, `${day}17:30:00Z`);
    app.setPreviousOnly(true);
    app.fireRealtime();
    await app.renderer.flush();
    assert.equal(app.button('REINTENTAR CARGA'), null);
    app.unmount();
    await app.mount();
    assert.equal(app.button('REENTENTAR CARGA'), null);
    assert.equal((await app.queue.read(USER)).snapshot.latest.timestamp, `${day}17:30:00Z`);
    assert.equal(find(app.renderer.tree, node => node.type === 'CustomAlert').props.visible, true);
    assert.equal(find(app.renderer.tree, node => node.type === 'CustomAlert').props.title, '📍 Fichaje Olvidado');
});

test('rotated corrected receipt does not block the valid next offline exit', async t => {
    const app = await dashboard({ seed: 0 });
    t.after(() => app.unmount());
    app.rows.push({ id: 'prior-entry', request_id: null, entry_type: 'entrada', timestamp: '2026-01-01T23:00:00Z' });
    app.fireRealtime();
    await app.renderer.flush();
    app.goOnline();
    assert.equal((await app.queue.capture(USER, { type: 'salida', location, timestamp: '2026-01-02T00:10:00Z', requestId: ID1 })).status, 'confirmed');
    app.fireRealtime();
    await app.renderer.flush();
    app.rows[1].timestamp = '2026-01-01T23:55:00Z';
    app.setPreviousOnly(true);
    app.fireRealtime();
    await app.renderer.flush();
    assert.equal((await app.queue.read(USER)).snapshot.latest.timestamp, '2026-01-01T23:55:00Z');
    app.rows.splice(0, 2);
    app.setPreviousOnly(false);
    assert.equal((await app.queue.capture(USER, { type: 'entrada', location, timestamp: '2026-01-02T00:20:00Z', requestId: ID2 })).status, 'confirmed');
    app.fireRealtime();
    await app.renderer.flush();
    app.rows[0].timestamp = '2026-01-02T00:05:00Z';
    app.fireRealtime();
    await app.renderer.flush();
    assert.equal((await app.queue.read(USER)).snapshot.latest.timestamp, '2026-01-02T00:05:00Z');
    app.goOffline();
    const requestId = '33333333-3333-4333-8333-333333333333';
    const result = await app.queue.capture(USER, { type: 'salida', location, timestamp: '2026-01-02T00:06:00Z', requestId });
    assert.equal(result.status, 'pending');
    const state = await app.queue.read(USER);
    assert.equal(state.pending[0].event.request_id, requestId);
    assert.equal(state.pending[0].event.timestamp, '2026-01-02T00:06:00Z');
    assert.equal(state.pending[0].event.entry_type, 'salida');
    assert.equal(state.pending[0].event.latitude, location.latitude);
    assert.equal(state.pending[0].event.longitude, location.longitude);
});

test('a stale shorter dashboard read cannot reopen a verified closed turn or update reminders', async t => {
    const app = await dashboard({ seed: 1 });
    t.after(() => app.unmount());
    app.goOnline();
    app.button('REINTENTAR SINCRONIZACIÓN').props.onPress();
    await app.renderer.flush();
    const entrada = app.rows[0];
    const salida = {
        id: 'later-salida', entry_type: 'salida', request_id: null,
        timestamp: new Date(Date.parse(entrada.timestamp) + 60000).toISOString(),
    };
    app.rows.push(salida);
    app.fireRealtime();
    await app.renderer.flush();
    assert.equal(app.button('FICHAR ENTRADA').props.disabled, false);
    assert.equal(app.button('FICHAR SALIDA').props.disabled, true);
    assert.doesNotMatch(text(app.renderer.tree), /--:--/);
    const snapshot = (await app.queue.read(USER)).snapshot;
    const reminders = app.reminders;

    app.rows.pop(); // A lagging read still contains the acknowledged entrada, but not the newer salida.
    app.fireRealtime();
    await app.renderer.flush();
    assert.deepEqual((await app.queue.read(USER)).snapshot, snapshot);
    assert.equal(app.button('FICHAR ENTRADA').props.disabled, false);
    assert.equal(app.button('FICHAR SALIDA').props.disabled, true);
    assert.doesNotMatch(text(app.renderer.tree), /--:--/);
    assert.equal(app.reminders, reminders);

    app.rows.push(salida);
    app.fireRealtime();
    await app.renderer.flush();
    assert.equal(app.button('FICHAR SALIDA').props.disabled, true);
    assert.equal(app.reminders, reminders + 1);
});

test('remount rejects an older first response and preserves the persisted closed snapshot', async t => {
    const app = await dashboard({ seed: 0 });
    t.after(() => app.unmount());
    const entrada = { id: 'entry', entry_type: 'entrada', request_id: null, timestamp: new Date(Date.now() - 120000).toISOString() };
    const salida = { id: 'exit', entry_type: 'salida', request_id: null, timestamp: new Date(Date.now() - 60000).toISOString() };
    app.rows.push(entrada, salida);
    app.fireRealtime();
    await app.renderer.flush();
    assert.equal(app.button('FICHAR ENTRADA').props.disabled, false);
    assert.equal(app.button('FICHAR SALIDA').props.disabled, true);
    const closed = (await app.queue.read(USER)).snapshot;
    const reminders = app.reminders;

    app.unmount();
    app.rows.pop(); // The first post-remount response omits the already-verified salida.
    await app.mount();
    assert.deepEqual((await app.queue.read(USER)).snapshot, closed);
    assert.equal(app.button('FICHAR ENTRADA').props.disabled, true);
    assert.equal(app.button('FICHAR SALIDA').props.disabled, true);
    assert.ok(app.button('REINTENTAR CARGA'));
    assert.equal(app.reminders, reminders);

    app.rows.push(salida);
    app.button('REINTENTAR CARGA').props.onPress();
    await app.renderer.flush();
    assert.equal(app.button('REINTENTAR CARGA'), null);
    assert.equal(app.button('FICHAR ENTRADA').props.disabled, false);
    assert.equal(app.button('FICHAR SALIDA').props.disabled, true);
    assert.equal(app.reminders, reminders + 1);
});

test('realtime during failed GPS coalesces one normal refresh after release', async t => {
    const app = await dashboard({ seed: 1 });
    t.after(() => app.unmount());
    app.goOffline();
    const gps = app.blockLocation();
    const reads = app.reads;
    const reminders = app.reminders;
    app.button('FICHAR SALIDA').props.onPress();
    await app.renderer.flush();
    app.timers.advance(4000);
    app.fireRealtime();
    app.fireRealtime();
    await app.renderer.flush();
    assert.equal(app.reads, reads);
    assert.equal(app.calls.length, 0);
    gps.reject(new Error('GPS unavailable'));
    await app.renderer.flush();
    assert.equal(app.reads, reads + 1);
    assert.equal(app.reminders, reminders + 1);
    assert.equal(app.calls.length, 0, 'a deferred normal refresh must not force a retry');
    app.timers.advance(5999);
    await app.renderer.flush();
    assert.equal(app.calls.length, 0);
    app.timers.advance(1);
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.equal(app.reads, reads + 1);
});

test('realtime during successful GPS still queues one refresh after capture', async t => {
    const app = await dashboard({ seed: 0 });
    t.after(() => app.unmount());
    app.goOnline();
    const gps = app.blockLocation();
    const reads = app.reads;
    app.button('FICHAR ENTRADA').props.onPress();
    await app.renderer.flush();
    app.fireRealtime();
    app.fireRealtime();
    await app.renderer.flush();
    assert.equal(app.reads, reads);
    gps.resolve();
    await app.renderer.flush();
    assert.equal(app.calls.length, 1);
    assert.equal(app.reads, reads + 2, 'capture refresh plus one coalesced realtime refresh');
    assert.equal(app.button('FICHAR SALIDA').props.disabled, false);
});

test('realtime for a new account during an old account GPS wait refreshes only the current account', async t => {
    const app = await dashboard({ seed: 1 });
    t.after(() => app.unmount());
    app.goOffline();
    const gps = app.blockLocation();
    app.button('FICHAR SALIDA').props.onPress();
    await app.renderer.flush();
    app.fireRealtime();
    app.switchUser('user-b');
    await app.renderer.flush();
    app.addRowFor('user-b', { id: 'new-entry', entry_type: 'entrada', timestamp: new Date().toISOString(), request_id: null });
    app.fireRealtime();
    const reads = app.reads;
    gps.resolve();
    await app.renderer.flush();
    assert.equal(app.calls.length, 0);
    assert.equal(app.reads, reads + 1);
    assert.match(text(app.renderer.tree), /Entrada/);
    assert.equal(app.button('FICHAR ENTRADA').props.disabled, true);
    assert.equal(app.button('FICHAR SALIDA').props.disabled, false);
    assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID1]);
});

test('successful same-queue realtime refreshes do not postpone an existing automatic retry', async t => {
    const app = await dashboard({ seed: 1 });
    t.after(() => app.unmount());
    app.goOffline();
    app.rows.push(
        { id: 'older-in', entry_type: 'entrada', request_id: null, timestamp: new Date(Date.now() - 600000).toISOString() },
        { id: 'older-out', entry_type: 'salida', request_id: null, timestamp: new Date(Date.now() - 300000).toISOString() },
    );
    app.fireRealtime();
    await app.renderer.flush();
    assert.equal(app.timers.size, 1);
    app.timers.advance(4000);
    app.fireRealtime();
    await app.renderer.flush();
    app.timers.advance(4000);
    app.fireRealtime();
    await app.renderer.flush();
    app.timers.advance(1999);
    await app.renderer.flush();
    assert.equal(app.calls.length, 0);
    app.timers.advance(1);
    await app.renderer.flush();
    assert.deepEqual(app.calls.map(call => call.params.p_request_id), [ID1]);
    assert.deepEqual((await app.queue.read(USER)).pending.map(item => item.event.request_id), [ID1]);
});

test('remount waits for an in-flight retry and does not enable a stale pre-sync turn', async t => {
    const app = await dashboard({ seed: 1 });
    t.after(() => app.unmount());
    app.goOnline();
    const rpc = app.blockNextRpc({ ignoreAbort: true });
    app.button('REINTENTAR SINCRONIZACIÓN').props.onPress();
    await app.renderer.flush();
    const oldRenderer = app.renderer;
    app.unmount();
    await app.mount();
    assert.equal(app.calls.length, 1);
    app.setStaleReads(true);
    rpc.resolve();
    await app.renderer.flush();
    await oldRenderer.flush();
    assert.equal(oldRenderer.updatesAfterUnmount, 0);
    assert.equal(app.calls.length, 1);
    assert.ok(app.button('REINTENTAR CARGA'), 'a read older than an acknowledged punch must stay locked');
    assert.equal(app.button('FICHAR ENTRADA').props.disabled, true);
    app.setStaleReads(false);
    app.button('REINTENTAR CARGA').props.onPress();
    await app.renderer.flush();
    assert.equal(app.button('REINTENTAR CARGA'), null);
    assert.equal(app.button('FICHAR ENTRADA').props.disabled, true);
    assert.equal(app.button('FICHAR SALIDA').props.disabled, false);
});
