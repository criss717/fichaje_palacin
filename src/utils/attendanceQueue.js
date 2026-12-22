import { createAttendanceOutbox, effectiveConfirmedRow, sameAttendanceRow } from './attendanceOutbox.js';
import { loadDashboardEntries, NETWORK_TIMEOUT_MS } from './attendanceRequest.js';
export { effectiveConfirmedRow, sameAttendanceRow } from './attendanceOutbox.js';
import { syncPendingPunch } from './attendanceRpc.js';

/**
 * Glue between the durable queue, the RPC transport and the dashboard.
 * It captures a punch locally before trying the network, drains the backlog in
 * order, and never lets a doubtful result disappear from the queue.
 */
export const ATTENDANCE_QUEUE_SCOPE = 'fichaje-palacin';
const MAX_DRAIN_PER_CALL = 20;
const snapshotTails = new Map();

// A read and replacement must stay together across queue instances in this
// runtime, including an old mount finishing while a new mount is loading.
const serializeSnapshot = (project, userId, work) => {
    const key = JSON.stringify([project, userId]);
    const previous = snapshotTails.get(key) || Promise.resolve();
    const run = previous.then(work);
    const tail = run.then(() => undefined, () => undefined);
    snapshotTails.set(key, tail);
    tail.then(() => {
        if (snapshotTails.get(key) === tail) snapshotTails.delete(key);
    });
    return run;
};

const randomUuid = () => {
    const bytes = new Array(16);
    for (let index = 0; index < 16; index += 1) {
        bytes[index] = Math.floor(Math.random() * 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.map(byte => byte.toString(16).padStart(2, '0'));
    return [
        hex.slice(0, 4).join(''),
        hex.slice(4, 6).join(''),
        hex.slice(6, 8).join(''),
        hex.slice(8, 10).join(''),
        hex.slice(10, 16).join(''),
    ].join('-');
};

const asNumber = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);

const checkedAuth = async supabase => {
    let timer;
    try {
        return await Promise.race([supabase.auth.getUser(), new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('TIMEOUT')), NETWORK_TIMEOUT_MS);
        })]);
    } finally { clearTimeout(timer); }
};

const timeOf = value => {
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : null;
};

const toRow = value => {
    if (!value || typeof value !== 'object') return null;
    const { id, entry_type, timestamp } = value;
    if (id === undefined || id === null || id === '') return null;
    if (entry_type !== 'entrada' && entry_type !== 'salida') return null;
    if (typeof timestamp !== 'string' || timeOf(timestamp) === null) return null;
    return {
        id,
        entry_type,
        timestamp,
        request_id: typeof value.request_id === 'string' ? value.request_id : null,
    };
};

/**
 * Builds the minimal snapshot the queue understands from raw server rows.
 * Returns null when any row is unusable, so an unreadable day is never stored
 * as a verified empty ledger.
 */
export const buildSnapshot = rows => {
    if (!Array.isArray(rows)) return null;
    const entries = [];
    for (const raw of rows) {
        const row = toRow(raw);
        if (!row) return null;
        entries.push(row);
    }
    const latest = entries.reduce((last, row) => (
        !last || Date.parse(row.timestamp) > Date.parse(last.timestamp) ? row : last
    ), null);
    return { entries, latest };
};

const DRAIN_OUTCOME = {
    idle: 'idle',
    confirmed: 'confirmed',
    conflict: 'conflict',
    blocked: 'blocked',
    rejected: 'rejected',
    invalid: 'invalid',
    unknown: 'unknown',
    'identity-mismatch': 'identity-mismatch',
    deferred: 'deferred',
};

export const createAttendanceQueue = ({ storage, supabase, project = ATTENDANCE_QUEUE_SCOPE } = {}) => {
    if (!storage) throw new Error('Invalid storage');
    if (!supabase) throw new Error('Invalid supabase client');
    const outbox = createAttendanceOutbox(storage, { scope: project });
    let refreshChain = Promise.resolve();

    const read = userId => outbox.read(userId);

    const applySnapshot = async (userId, snapshot, isCurrent) => {
        if (!snapshot || !Array.isArray(snapshot.entries)) return false;
        const entries = [];
        for (const raw of snapshot.entries) {
            const row = toRow(raw);
            if (!row) return false;
            entries.push(row);
        }
        const rawLatest = snapshot.latest ?? null;
        const latest = rawLatest === null ? null : toRow(rawLatest);
        if (rawLatest !== null && !latest) return false;

        const incoming = latest ? timeOf(latest.timestamp) : null;
        const state = await outbox.read(userId);
        const previousRow = state.snapshot?.latest;
        const knownRows = [...(state.snapshot?.entries || []),
            ...state.confirmed.map(receipt => effectiveConfirmedRow(state.snapshot, receipt))];
        // A superseded version can be later, or differ below JS millisecond precision.
        let verify = entries.some(row => knownRows.some(known =>
            sameAttendanceRow(known, row) && known.timestamp !== row.timestamp));
        const previous = previousRow ? timeOf(previousRow.timestamp) : null;
        if (previous !== null && (incoming === null || incoming < previous)) {
            // An older view is safe only when it still contains the exact prior
            // latest row, with its edited time covered by the incoming latest.
            const credibleLatest = incoming !== null && entries.some(row =>
                sameAttendanceRow(latest, row) && timeOf(row.timestamp) === incoming) &&
                entries.every(row => timeOf(row.timestamp) <= incoming);
            const corrected = credibleLatest && entries.find(row =>
                sameAttendanceRow(previousRow, row) && timeOf(row.timestamp) !== previous &&
                timeOf(row.timestamp) <= incoming);
            if (!corrected) return false;
            verify = true;
        }
        if (verify) {
            try {
                const auth = await checkedAuth(supabase);
                if (auth.error || auth.data?.user?.id !== userId || !isCurrent()) return false;
                const fresh = await loadDashboardEntries(supabase);
                const currentAuth = await checkedAuth(supabase);
                if (currentAuth.error || currentAuth.data?.user?.id !== userId) return false;
                const confirmed = buildSnapshot([...fresh.previous, ...fresh.today]);
                const canonical = value => JSON.stringify(value && {
                    latest: value.latest, entries: value.entries.map(row => JSON.stringify(row)).sort(),
                });
                if (!isCurrent() || canonical(confirmed) !== canonical({ entries, latest })) return false;
            } catch (_) { return false; }
        }
        if (!isCurrent()) return false;
        await outbox.replaceSnapshot(userId, { entries, latest });
        return true;
    };

    // Serialize within this queue and across instances for the same account.
    const refresh = (userId, snapshot, { isCurrent = () => true } = {}) => {
        const run = refreshChain.then(() => serializeSnapshot(project, userId, () => applySnapshot(userId, snapshot, isCurrent)));
        refreshChain = run.then(() => undefined, () => undefined);
        return run;
    };

    const drain = async (userId, { limit = MAX_DRAIN_PER_CALL, canSubmit, signal } = {}) => {
        let sent = 0;
        let outcome = 'idle';
        let reason;
        while (sent < limit) {
            const result = await syncPendingPunch({ supabase, outbox, userId, canSubmit, signal });
            if (result.status === 'idle') {
                outcome = sent > 0 ? 'confirmed' : 'idle';
                break;
            }
            if (result.status !== 'confirmed') {
                outcome = DRAIN_OUTCOME[result.status] ?? 'unknown';
                reason = result.reason;
                break;
            }
            sent += 1;
            outcome = 'confirmed';
        }
        return { outcome, sent, reason };
    };

    const capture = async (userId, {
        type,
        location = {},
        gpsTimeout = false,
        timestamp = new Date().toISOString(),
        requestId,
    } = {}, { signal } = {}) => {
        const event = {
            request_id: requestId ?? randomUuid(),
            entry_type: type,
            timestamp,
            latitude: asNumber(location.latitude),
            longitude: asNumber(location.longitude),
            accuracy: asNumber(location.accuracy),
            gps_timeout: gpsTimeout === true,
        };

        try {
            await outbox.enqueue(userId, event);
        } catch (error) {
            const message = String(error?.message ?? 'No se pudo guardar el fichaje.');
            if (/verified snapshot/i.test(message)) {
                return { status: 'unverified', requestId: event.request_id, reason: message };
            }
            if (/conflict requires review/i.test(message)) {
                return { status: 'blocked', requestId: event.request_id, reason: message };
            }
            return { status: 'invalid', requestId: event.request_id, reason: message };
        }

        let drained;
        try {
            drained = await drain(userId, { signal });
        } catch (error) {
            // Un fichaje ya guardado nunca se pierde por un fallo al enviarlo.
            return { status: 'pending', requestId: event.request_id, reason: error?.message };
        }
        if (drained.outcome === 'confirmed') {
            return { status: 'confirmed', requestId: event.request_id };
        }
        if (drained.outcome === 'unknown' || drained.outcome === 'deferred') {
            return { status: 'pending', requestId: event.request_id, reason: drained.reason };
        }
        return { status: drained.outcome, requestId: event.request_id, reason: drained.reason };
    };

    return { read, refresh, drain, capture };
};
