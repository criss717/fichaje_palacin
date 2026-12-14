import { createAttendanceOutbox } from './attendanceOutbox.js';
import { syncPendingPunch } from './attendanceRpc.js';

/**
 * Glue between the durable queue, the RPC transport and the dashboard.
 * It captures a punch locally before trying the network, drains the backlog in
 * order, and never lets a doubtful result disappear from the queue.
 */
export const ATTENDANCE_QUEUE_SCOPE = 'fichaje-palacin';
const MAX_DRAIN_PER_CALL = 20;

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
};

export const createAttendanceQueue = ({ storage, supabase, project = ATTENDANCE_QUEUE_SCOPE } = {}) => {
    if (!storage) throw new Error('Invalid storage');
    if (!supabase) throw new Error('Invalid supabase client');
    const outbox = createAttendanceOutbox(storage, { scope: project });
    const lastApplied = new Map();
    let refreshChain = Promise.resolve();

    const read = userId => outbox.read(userId);

    const applySnapshot = async (userId, snapshot) => {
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
        const previous = lastApplied.get(userId);
        if (previous !== undefined && (incoming === null || incoming < previous)) return false;

        await outbox.replaceSnapshot(userId, { entries, latest });
        lastApplied.set(userId, incoming === null ? (previous ?? 0) : incoming);
        return true;
    };

    // Serialised so two refreshes can never land out of order.
    const refresh = (userId, snapshot) => {
        const run = refreshChain.then(() => applySnapshot(userId, snapshot));
        refreshChain = run.then(() => undefined, () => undefined);
        return run;
    };

    const drain = async (userId, { limit = MAX_DRAIN_PER_CALL } = {}) => {
        let sent = 0;
        let outcome = 'idle';
        let reason;
        while (sent < limit) {
            const result = await syncPendingPunch({ supabase, outbox, userId });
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
    } = {}) => {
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
            drained = await drain(userId);
        } catch (error) {
            // Un fichaje ya guardado nunca se pierde por un fallo al enviarlo.
            return { status: 'pending', requestId: event.request_id, reason: error?.message };
        }
        if (drained.outcome === 'confirmed') {
            return { status: 'confirmed', requestId: event.request_id };
        }
        if (drained.outcome === 'unknown') {
            return { status: 'pending', requestId: event.request_id, reason: drained.reason };
        }
        return { status: drained.outcome, requestId: event.request_id, reason: drained.reason };
    };

    return { read, refresh, drain, capture };
};
