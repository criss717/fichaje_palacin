export const NETWORK_TIMEOUT_MS = 8000;
const now = () => globalThis.performance?.now?.() ?? Date.now();

const timeLeft = duration => {
    const end = now() + duration;
    return () => {
        const left = end - now();
        if (left <= 0) throw new Error('TIMEOUT');
        return left;
    };
};

const withDeadline = (operation, duration, onTimeout = () => {}) => {
    const end = now() + duration;
    let timer;
    let expired = false;
    const timeoutError = () => {
        if (!expired) {
            expired = true;
            try { onTimeout(); } catch (_) { /* El plazo sigue vigente. */ }
        }
        return new Error('TIMEOUT');
    };
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(timeoutError()), duration);
    });
    const task = Promise.resolve().then(() => {
        if (now() >= end) throw timeoutError();
        return operation();
    }).then(value => {
        if (now() >= end) throw timeoutError();
        return value;
    });
    return Promise.race([task, timeout]).finally(() => clearTimeout(timer));
};

const verifiedUser = async (supabase, duration) => {
    const { data, error } = await withDeadline(() => supabase.auth.getUser(), duration);
    if (error) throw error;
    if (!data?.user) throw new Error('No se pudo verificar la sesión del usuario.');
    return data.user;
};

const readQuery = (query, duration) => {
    const controller = new AbortController();
    const request = query.abortSignal(controller.signal);
    return withDeadline(() => request, duration, () => controller.abort());
};

const checkedRows = response => {
    if (response?.error) throw response.error;
    if (!Array.isArray(response?.data)) throw new Error('No se pudieron verificar los fichajes.');
    return response.data;
};

const startOfTodayISO = () => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    return start.toISOString();
};

export const loadDashboardEntries = async (supabase, duration = NETWORK_TIMEOUT_MS) => {
    const left = timeLeft(duration);
    const user = await verifiedUser(supabase, left());
    const start = startOfTodayISO();
    const today = checkedRows(await readQuery(supabase.from('time_entries')
        .select('*').eq('user_id', user.id).gte('timestamp', start)
        .order('timestamp', { ascending: true }), left()));
    let previous = [];
    if (!today.length) {
        previous = checkedRows(await readQuery(supabase.from('time_entries')
            .select('*').eq('user_id', user.id).lt('timestamp', start)
            .order('timestamp', { ascending: false }).limit(1), left()));
    }
    return { today, previous };
};

const postgresRejection = ({ error, status }) => (
    Number.isInteger(status) && status >= 400 && status < 500 &&
    typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) &&
    typeof error.message === 'string' &&
    Object.prototype.hasOwnProperty.call(error, 'details') &&
    Object.prototype.hasOwnProperty.call(error, 'hint')
);

const writeOnce = async (query, duration) => {
    const controller = new AbortController();
    const request = query.abortSignal(controller.signal); // Todavía no se ha enviado.
    let submitted = false;
    try {
        const response = await withDeadline(() => {
            submitted = true;
            return request;
        }, duration, () => controller.abort());
        // postgrest-js puede convertir un 404 vacío en 204; solo aceptamos 201.
        if (response?.error === null && response.status === 201) return { status: 'confirmed' };
        if (response && postgresRejection(response)) return { status: 'rejected' };
        return { status: 'unknown' };
    } catch (error) {
        if (!submitted) throw error;
        return { status: 'unknown' };
    }
};

export const submitOnlinePunch = async ({
    supabase, type, customTimestamp = null, locationData = {}, duration = NETWORK_TIMEOUT_MS,
}) => {
    const left = timeLeft(duration);
    const user = await verifiedUser(supabase, left());
    let latestQuery = supabase.from('time_entries').select('id, entry_type, timestamp')
        .eq('user_id', user.id).order('timestamp', { ascending: false }).limit(1);
    if (!customTimestamp) latestQuery = latestQuery.gte('timestamp', startOfTodayISO());
    const latest = checkedRows(await readQuery(latestQuery, left()))[0];
    if (type === 'entrada' && latest?.entry_type === 'entrada') return { status: 'already-in' };
    if (type === 'salida' && (!latest || latest.entry_type === 'salida')) {
        return { status: customTimestamp ? 'corrective-closed' : 'already-out' };
    }

    const entryData = { user_id: user.id, entry_type: type, ...locationData };
    if (customTimestamp) entryData.timestamp = customTimestamp.toISOString();
    const durationLeft = left(); // Si ya venció, todavía no se ha iniciado el INSERT.
    const query = supabase.from('time_entries').insert([entryData]);
    return writeOnce(query, durationLeft);
};
