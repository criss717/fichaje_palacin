/**
 * Sends one queued attendance punch to Supabase and reports the outcome
 * honestly. It never regenerates the request id, never retries on its own and
 * never treats a missing confirmation as success.
 */
export const RPC_TIMEOUT_MS = 8000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RPC_NAME = 'register_offline_punch';
const isAbortSignal = signal => {
    try {
        const prototype = Object.getPrototypeOf(new AbortController().signal);
        return Object.getPrototypeOf(signal) === prototype &&
            typeof Object.getOwnPropertyDescriptor(prototype, 'aborted')?.get?.call(signal) === 'boolean' &&
            !['aborted', 'addEventListener', 'removeEventListener'].some(key => Object.prototype.hasOwnProperty.call(signal, key)) &&
            typeof signal.addEventListener === 'function' && typeof signal.removeEventListener === 'function';
    } catch (_) { return false; }
};

const now = () => globalThis.performance?.now?.() ?? Date.now();

const timeLeft = duration => {
    const end = now() + duration;
    return () => Math.max(0, end - now());
};

const deadlineError = () => Object.assign(
    new Error('La operación de red excedió el plazo de espera.'),
    { code: 'DEADLINE' },
);

const withDeadline = (operation, duration, onTimeout = () => {}) => new Promise((resolve, reject) => {
    let settled = false;
    const end = now() + Math.max(0, duration);
    const finish = (handler, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        handler(value);
    };
    const timeout = () => {
        if (settled) return;
        try { onTimeout(); } catch (_) { /* El plazo sigue vigente. */ }
        finish(reject, deadlineError());
    };
    const timer = setTimeout(timeout, Math.max(0, duration));
    if (typeof timer?.unref === 'function') timer.unref();
    Promise.resolve()
        .then(() => {
            if (now() >= end) { timeout(); return; }
            return operation();
        })
        .then(value => {
            if (now() >= end) timeout();
            else finish(resolve, value);
        }, error => finish(reject, error));
});

const verifiedUser = async (supabase, duration) => {
    if (!supabase?.auth?.getUser) throw new Error('El cliente de sesión no está disponible.');
    const { data, error } = await withDeadline(() => supabase.auth.getUser(), duration);
    if (error) throw error;
    if (!data?.user?.id) throw new Error('No se pudo verificar la sesión del usuario.');
    return data.user;
};

const sameId = (first, second) => (
    typeof first === 'string' && typeof second === 'string' &&
    first.toLowerCase() === second.toLowerCase()
);

const validServerId = value => (
    (typeof value === 'string' && value.length > 0 && value.length <= 64) ||
    Number.isInteger(value)
);

const structuredError = response => {
    const error = response?.error;
    if (!error || typeof error !== 'object') return null;
    if (typeof error.code !== 'string' || !/^[0-9A-Z]{5}$/.test(error.code)) return null;
    const { status } = response;
    if (!Number.isInteger(status) || status < 400 || status >= 500) return null;
    return error;
};

const acceptedPayload = (data, requestId) => {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const status = data.status ?? data.state ?? data.result;
    if (status !== 'registered' && status !== 'already_registered') return null;
    const echoed = data.request_id ?? data.requestId;
    if (echoed !== undefined && !sameId(echoed, requestId)) return null;
    const serverId = data.id ?? data.entry_id ?? data.time_entry_id;
    if (!validServerId(serverId)) return null;
    return { serverId };
};

const hasPosition = event => (
    typeof event.latitude === 'number' && Number.isFinite(event.latitude) &&
    typeof event.longitude === 'number' && Number.isFinite(event.longitude)
);

/**
 * Reads the FIFO head of one account's queue and tries to register it.
 * Only `confirmed` means the server stored the punch. `unknown` and `rejected`
 * leave the queue untouched so the same request id can be retried later.
 * A canSubmit guard requires its lifecycle signal, which the caller must abort
 * whenever the guard becomes false, including during SDK token lookup.
 */
export const syncPendingPunch = async ({ supabase, outbox, userId, duration = RPC_TIMEOUT_MS, canSubmit, signal }) => {
    if (!outbox || typeof outbox.read !== 'function') throw new Error('Invalid outbox');
    if (canSubmit !== undefined && (typeof canSubmit !== 'function' || !isAbortSignal(signal))) return { status: 'deferred' };
    const left = timeLeft(duration);

    const state = await outbox.read(userId);
    const head = state?.pending?.[0];
    if (!head) return { status: 'idle' };

    const event = head.event ?? {};
    if (head.conflict !== null && head.conflict !== undefined) {
        return { status: 'blocked', requestId: event.request_id, conflict: head.conflict };
    }
    if (typeof event.request_id !== 'string' || !UUID.test(event.request_id)) {
        return { status: 'invalid', reason: 'El fichaje pendiente no tiene un identificador válido.' };
    }
    if (!hasPosition(event) && event.gps_timeout !== true) {
        return {
            status: 'invalid',
            requestId: event.request_id,
            reason: 'Un fichaje sin coordenadas exige que el plazo del GPS haya vencido.',
        };
    }

    const user = await verifiedUser(supabase, left());
    if (user.id !== userId) {
        return { status: 'identity-mismatch', requestId: event.request_id };
    }

    const params = {
        p_request_id: event.request_id,
        p_entry_type: event.entry_type,
        p_captured_at: event.timestamp,
        p_latitude: event.latitude,
        p_longitude: event.longitude,
        p_accuracy: event.accuracy,
        p_gps_timeout: event.gps_timeout,
    };

    const controller = new AbortController();
    const abortTransport = () => controller.abort();
    if (signal?.aborted) abortTransport();
    else signal?.addEventListener('abort', abortTransport, { once: true });
    const notSubmitted = Symbol('not submitted');
    let submitted = false;
    let response;
    try {
        // PostgREST is lazy: check at its thenable's submission boundary, not
        // merely before the asynchronous queue read and session verification.
        response = await withDeadline(() => ({
            then(resolve, reject) {
                if (controller.signal.aborted || left() <= 0 || (canSubmit && !canSubmit())) {
                    resolve(notSubmitted);
                    return;
                }
                submitted = true;
                return supabase.rpc(RPC_NAME, params).abortSignal(controller.signal).then(resolve, reject);
            },
        }), left(), () => controller.abort());
    } catch (error) {
        if (!submitted) throw error;
        return { status: 'unknown', requestId: event.request_id, reason: error?.message };
    } finally {
        signal?.removeEventListener('abort', abortTransport);
    }
    if (response === notSubmitted) return { status: 'deferred', requestId: event.request_id };

    const error = structuredError(response);
    if (error) {
        if (error.code === 'P0001') {
            await outbox.markConflict(userId, event.request_id, 'P0001');
            return { status: 'conflict', requestId: event.request_id, reason: error.message };
        }
        return { status: 'rejected', requestId: event.request_id, reason: error.message };
    }

    const accepted = response?.error ? null : acceptedPayload(response?.data, event.request_id);
    if (!accepted) {
        return { status: 'unknown', requestId: event.request_id, reason: 'Respuesta sin confirmación.' };
    }

    await outbox.acknowledge(userId, event.request_id, accepted.serverId);
    return { status: 'confirmed', requestId: event.request_id, serverId: accepted.serverId };
};
