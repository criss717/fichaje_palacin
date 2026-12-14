const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createContext, SourceTextModule, SyntheticModule } = require('node:vm');

const fix = { coords: { latitude: 40, longitude: -3, accuracy: 10 } };
const flush = () => new Promise(resolve => setImmediate(resolve));

async function setup({
    services = true, status = 'granted', getPosition = () => fix,
    getServices = () => services, getForegroundStatus = () => ({ status }),
} = {}) {
    const timers = new Map();
    const delays = [];
    let timerId = 0;
    let positionCalls = 0;
    const context = createContext({
        setTimeout(callback, delay) {
            delays.push(delay);
            timers.set(++timerId, callback);
            return timerId;
        },
        clearTimeout(id) { timers.delete(id); },
    });
    const expo = {
        hasServicesEnabledAsync: getServices,
        requestForegroundPermissionsAsync: () => ({ status }),
        getForegroundPermissionsAsync: getForegroundStatus,
        Accuracy: { Balanced: 3 },
        getCurrentPositionAsync: options => getPosition(++positionCalls, options),
    };
    const location = new SyntheticModule(Object.keys(expo), function () {
        for (const [name, value] of Object.entries(expo)) this.setExport(name, value);
    }, { context });
    const native = new SyntheticModule(['Platform'], function () {
        this.setExport('Platform', { OS: 'android' });
    }, { context });
    const target = new SourceTextModule(
        readFileSync(join(__dirname, '../src/utils/location.js'), 'utf8'), { context }
    );
    await target.link(name => ({
        'expo-location': location,
        'react-native': native,
    })[name]);
    await target.evaluate();
    return { ...target.namespace, timers, delays, positionCalls: () => positionCalls };
}

test('a stalled position times out and its late result cannot complete the retry', async () => {
    let finishFirst;
    const pending = new Promise(resolve => { finishFirst = resolve; });
    const api = await setup({ getPosition: count => count === 1 ? pending : fix });
    const first = api.getCurrentLocation();
    await flush();
    assert.deepEqual(api.delays, [15000]);
    const expired = assert.rejects(first, { message: 'LOCATION_TIMEOUT' });
    api.timers.values().next().value();
    await expired;
    assert.equal(api.timers.size, 0);
    assert.equal(api.getLocationErrorMessage('LOCATION_TIMEOUT'),
        'La ubicación tardó demasiado. Comprueba que tienes señal e inténtalo de nuevo.');
    const retry = api.getCurrentLocation({ allowTimeoutWithoutPosition: true });
    finishFirst({ coords: { latitude: 41, longitude: -3, accuracy: 20 } });
    assert.deepEqual({ ...await retry }, { ...fix.coords, device_type: 'mobile' });
    assert.equal(api.positionCalls(), 2);
    assert.equal(api.timers.size, 0);
});

test('GPS disabled and denied permissions still prevent position acquisition', async () => {
    for (const [options, message] of [
        [{ services: false, status: 'denied' }, 'GPS_DISABLED'],
        [{ status: 'denied' }, 'PERMISSION_DENIED'],
    ]) {
        const api = await setup(options);
        await assert.rejects(api.getCurrentLocation({ allowTimeoutWithoutPosition: true }), { message });
        assert.equal(api.positionCalls(), 0);
        assert.equal(api.timers.size, 0);
    }
});

test('an immediate provider error retains its existing public error', async () => {
    const api = await setup({ getPosition: () => Promise.reject(new Error('provider')) });
    await assert.rejects(api.getCurrentLocation(), { message: 'LOCATION_UNAVAILABLE' });
    assert.equal(api.timers.size, 0);
});

test('only an actual deadline with granted permission allows null coordinates', async () => {
    const api = await setup({ getPosition: () => new Promise(() => {}) });
    const result = api.getCurrentLocation({ allowTimeoutWithoutPosition: true });
    const settled = result.then(value => ({ value }), error => ({ error: error.message }));
    await flush();
    assert.deepEqual(api.delays, [15000]);
    api.timers.values().next().value();
    const outcome = await settled;
    assert.equal(outcome.error, undefined);
    assert.deepEqual({ ...outcome.value }, {
        latitude: null, longitude: null, accuracy: null, device_type: 'mobile',
    });
    assert.equal(api.positionCalls(), 1);
    assert.equal(api.timers.size, 0);
});

test('a provider error named like the deadline still blocks the punch', async () => {
    const api = await setup({ getPosition: () => Promise.reject(new Error('LOCATION_TIMEOUT')) });
    await assert.rejects(
        api.getCurrentLocation({ allowTimeoutWithoutPosition: true }),
        { message: 'LOCATION_UNAVAILABLE' },
    );
    assert.equal(api.timers.size, 0);
});

test('a provider response without coordinates cannot use the timeout fallback', async () => {
    const api = await setup({ getPosition: () => ({ coords: { latitude: null, longitude: null } }) });
    await assert.rejects(
        api.getCurrentLocation({ allowTimeoutWithoutPosition: true }),
        { message: 'LOCATION_UNAVAILABLE' },
    );
    assert.equal(api.timers.size, 0);
});

test('the fallback is blocked if the initial settings change while waiting for GPS', async () => {
    let reads = 0;
    for (const [options, expected] of [
        [{ getServices: () => ++reads === 1 }, 'GPS_DISABLED'],
        [{ getForegroundStatus: () => ({ status: 'denied' }) }, 'PERMISSION_DENIED'],
    ]) {
        reads = 0;
        const api = await setup({ ...options, getPosition: () => new Promise(() => {}) });
        const result = api.getCurrentLocation({ allowTimeoutWithoutPosition: true });
        const rejected = assert.rejects(result, { message: expected });
        await flush();
        api.timers.values().next().value();
        await rejected;
        assert.equal(api.timers.size, 0);
    }
});

test('if settings cannot be rechecked, the fallback times out without returning coordinates', async () => {
    const never = new Promise(() => {});
    const api = await setup({ getForegroundStatus: () => never, getPosition: () => never });
    const result = api.getCurrentLocation({ allowTimeoutWithoutPosition: true });
    const rejected = assert.rejects(result, { message: 'LOCATION_UNAVAILABLE' });
    // The test runner must not leave a pending assertion if the fallback does not exist.
    rejected.catch(() => {});
    await flush();
    api.timers.values().next().value();
    await flush();
    assert.deepEqual(api.delays, [15000, 2000]);
    api.timers.values().next().value();
    await rejected;
    assert.equal(api.timers.size, 0);
});

test('malformed initial GPS status blocks position acquisition', async () => {
    const api = await setup({ getServices: () => ({ enabled: false }) });
    await assert.rejects(
        api.getCurrentLocation({ allowTimeoutWithoutPosition: true }),
        { message: 'LOCATION_UNAVAILABLE' },
    );
    assert.equal(api.positionCalls(), 0);
});

test('malformed GPS recheck cannot authorize the null fallback', async () => {
    let reads = 0;
    const api = await setup({
        getServices: () => ++reads === 1 ? true : { enabled: false },
        getPosition: () => new Promise(() => {}),
    });
    const result = api.getCurrentLocation({ allowTimeoutWithoutPosition: true });
    const rejected = assert.rejects(result, { message: 'LOCATION_UNAVAILABLE' });
    await flush();
    api.timers.values().next().value();
    await rejected;
    assert.equal(api.positionCalls(), 1);
    assert.equal(api.timers.size, 0);
});
