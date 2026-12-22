const VERSION = 1;
const KEY_PREFIX = 'attendance-outbox:v1:';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EVENT_KEYS = ['request_id', 'entry_type', 'timestamp', 'latitude', 'longitude', 'accuracy', 'gps_timeout'];
const ROW_KEYS = ['id', 'entry_type', 'timestamp', 'request_id'];

// Shared by all instances of this module in this JS runtime, not across runtimes.
const tails = new Map();

function serialize(key, work) {
  const previous = tails.get(key) || Promise.resolve();
  const result = previous.then(work);
  const tail = result.then(() => undefined, () => undefined);
  tails.set(key, tail);
  tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return result;
}

function requireObject(value, keys, exact = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      keys.some((key) => !Object.prototype.hasOwnProperty.call(value, key)) ||
      (exact && Object.keys(value).length !== keys.length)) {
    throw new Error('Invalid object shape');
  }
}

function requireName(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Invalid ${name}`);
  return value;
}

function requireUuid(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw new Error('Invalid request ID');
  return value;
}

function sameUuid(first, second) {
  return first !== null && second !== null && first.toLowerCase() === second.toLowerCase();
}

export function sameAttendanceRow(first, second) {
  if (!first || !second || first.id === undefined || first.id === null || first.id !== second.id ||
      first.entry_type !== second.entry_type) return false;
  if (first.request_id == null && second.request_id == null) return true;
  return typeof first.request_id === 'string' && typeof second.request_id === 'string' &&
    sameUuid(first.request_id, second.request_id);
}

function requireId(value) {
  if ((typeof value === 'string' && value.trim()) ||
      (typeof value === 'number' && Number.isSafeInteger(value))) return value;
  throw new Error('Invalid confirmed ID');
}

function requireType(value) {
  if (value !== 'entrada' && value !== 'salida') throw new Error('Invalid entry type');
  return value;
}

// Compare whole UTC seconds and fractional digits separately, without truncating
// Postgres timestamps with more precision than JavaScript Date's milliseconds.
function parseTime(value) {
  if (typeof value !== 'string') throw new Error('Invalid timestamp');
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/i.exec(value);
  if (!match) throw new Error('Invalid timestamp');
  const [, year, month, day, hour, minute, second, fraction = '', zone] = match;
  const y = Number(year), m = Number(month), d = Number(day);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (m < 1 || m > 12 || d < 1 || d > days[m - 1] ||
      Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59 ||
      (zone.toUpperCase() !== 'Z' && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59))) {
    throw new Error('Invalid timestamp');
  }
  const whole = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}${zone.toUpperCase()}`);
  if (!Number.isFinite(whole)) throw new Error('Invalid timestamp');
  return { whole, fraction: fraction.replace(/0+$/, '') };
}

function compareTime(first, second) {
  const a = parseTime(first), b = parseTime(second);
  if (a.whole !== b.whole) return a.whole < b.whole ? -1 : 1;
  const length = Math.max(a.fraction.length, b.fraction.length);
  for (let i = 0; i < length; i++) {
    const left = a.fraction[i] || '0', right = b.fraction[i] || '0';
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
}

function captureRow(value, exact = false) {
  requireObject(value, ROW_KEYS, exact);
  requireId(value.id);
  requireType(value.entry_type);
  parseTime(value.timestamp);
  if (value.request_id !== null) requireUuid(value.request_id);
  return { id: value.id, entry_type: value.entry_type, timestamp: value.timestamp, request_id: value.request_id };
}

function captureSnapshot(value, exact = false) {
  if (value === null) return null;
  requireObject(value, ['entries', 'latest'], exact);
  if (!Array.isArray(value.entries)) throw new Error('Invalid snapshot entries');
  return {
    entries: Array.from(value.entries, (entry) => captureRow(entry, exact)),
    latest: value.latest === null ? null : captureRow(value.latest, exact),
  };
}

function captureEvent(value, exact = false) {
  requireObject(value, EVENT_KEYS, exact);
  requireUuid(value.request_id);
  requireType(value.entry_type);
  parseTime(value.timestamp);
  if (typeof value.gps_timeout !== 'boolean') throw new Error('Invalid GPS timeout');
  if (value.gps_timeout) {
    if (value.latitude !== null || value.longitude !== null || value.accuracy !== null) {
      throw new Error('GPS timeout requires null location');
    }
  } else if (!Number.isFinite(value.latitude) || value.latitude < -90 || value.latitude > 90 ||
             !Number.isFinite(value.longitude) || value.longitude < -180 || value.longitude > 180 ||
             (value.accuracy !== null && (!Number.isFinite(value.accuracy) || value.accuracy < 0))) {
    throw new Error('Invalid location');
  }
  return {
    request_id: value.request_id, entry_type: value.entry_type, timestamp: value.timestamp,
    latitude: value.latitude, longitude: value.longitude, accuracy: value.accuracy, gps_timeout: value.gps_timeout,
  };
}

function validateRecord(value) {
  requireObject(value, ['version', 'snapshot', 'confirmed', 'pending'], true);
  if (value.version !== VERSION) throw new Error('Unsupported version');
  const snapshot = captureSnapshot(value.snapshot, true);
  if (!Array.isArray(value.confirmed) || !Array.isArray(value.pending)) throw new Error('Invalid lists');
  const ids = new Set();
  const confirmed = value.confirmed.map((entry) => {
    const captured = captureRow(entry, true);
    if (captured.request_id === null || ids.has(captured.request_id.toLowerCase())) {
      throw new Error('Invalid confirmed request ID');
    }
    ids.add(captured.request_id.toLowerCase());
    return captured;
  });
  const pending = value.pending.map((item, index) => {
    requireObject(item, ['event', 'conflict'], true);
    const captured = captureEvent(item.event, true);
    const id = captured.request_id.toLowerCase();
    if (ids.has(id)) throw new Error('Duplicate pending request ID');
    ids.add(id);
    if (item.conflict !== null) {
      requireName(item.conflict, 'conflict');
      if (index !== 0) throw new Error('Conflict must be at head');
    }
    if (index > 0) {
      const previous = value.pending[index - 1].event;
      if (previous.entry_type === captured.entry_type || compareTime(captured.timestamp, previous.timestamp) <= 0) {
        throw new Error('Invalid pending sequence');
      }
    }
    return { event: captured, conflict: item.conflict };
  });
  return { version: VERSION, snapshot, confirmed, pending };
}

async function load(storage, key) {
  const raw = await storage.getItem(key);
  if (raw === null) return { version: VERSION, snapshot: null, confirmed: [], pending: [] };
  try {
    if (typeof raw !== 'string') throw new Error('Expected JSON string');
    return validateRecord(JSON.parse(raw));
  } catch (error) {
    throw new Error(`Invalid attendance outbox record: ${error.message}`);
  }
}

function rowsIn(snapshot) {
  return snapshot ? [...snapshot.entries, ...(snapshot.latest ? [snapshot.latest] : [])] : [];
}

function represented(row, snapshot) {
  // Displayed rows do not establish the latest state. Keep the acknowledged
  // overlay until the verified latest has caught up as well as displaying it.
  return snapshot.latest && compareTime(snapshot.latest.timestamp, row.timestamp) >= 0 &&
    rowsIn(snapshot).some((other) => other.id === row.id &&
      sameUuid(other.request_id, row.request_id) && other.entry_type === row.entry_type &&
      compareTime(other.timestamp, row.timestamp) === 0);
}

function hasCredibleLatest(snapshot) {
  const latest = snapshot?.latest;
  return Boolean(latest && snapshot.entries.some((row) =>
    sameAttendanceRow(latest, row) && compareTime(row.timestamp, latest.timestamp) === 0) &&
    snapshot.entries.every((row) => compareTime(row.timestamp, latest.timestamp) <= 0));
}

// The original receipt remains immutable for replay; only a verified covered
// row can supply its effective time, including a retained correction anchor.
export function effectiveConfirmedRow(snapshot, receipt) {
  if (!hasCredibleLatest(snapshot)) return receipt;
  return snapshot.entries.find((row) => sameAttendanceRow(receipt, row)) || receipt;
}

function latestConfirmed(state) {
  let latest = state.snapshot.latest;
  for (const entry of state.confirmed) {
    const effective = effectiveConfirmedRow(state.snapshot, entry);
    if (!latest || compareTime(effective.timestamp, latest.timestamp) > 0) latest = effective;
  }
  return latest;
}

function findConfirmed(state, requestId) {
  return [...state.confirmed, ...rowsIn(state.snapshot)].find((entry) => sameUuid(entry.request_id, requestId));
}

function headFor(state, requestId) {
  const head = state.pending[0];
  if (!head || !sameUuid(head.event.request_id, requestId)) throw new Error('Request is not the FIFO head');
  return head;
}

/**
 * One record per [project scope, account]. `snapshot` is the last verified
 * server view, `confirmed` holds unrepresented acknowledgements plus the
 * newest local acknowledgement as a high-water mark, and `pending` contains
 * captured RPC events. Consumers deduplicate these views by request_id/server
 * id. A null snapshot is unverified even with acknowledged rows present.
 */
export function createAttendanceOutbox(storage, { scope } = {}) {
  if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') {
    throw new Error('Invalid storage');
  }
  requireName(scope, 'scope');

  function transact(userId, update) {
    const key = KEY_PREFIX + JSON.stringify([scope, requireName(userId, 'user ID')]);
    return serialize(key, async () => {
      const state = await load(storage, key);
      if (update && update(state)) await storage.setItem(key, JSON.stringify(state));
      return state;
    });
  }

  return {
    async read(userId) {
      return transact(userId);
    },
    async replaceSnapshot(userId, snapshot) {
      const captured = captureSnapshot(snapshot);
      return transact(userId, (state) => {
        const previous = state.snapshot;
        state.snapshot = captured;
        if (captured && state.confirmed.length) {
          const newest = state.confirmed.reduce((last, entry) =>
            compareTime(entry.timestamp, last.timestamp) > 0 ? entry : last);
          state.confirmed = state.confirmed.filter((entry) => entry === newest || !represented(entry, captured));
          // Retain at most one previously verified correction per remaining
          // receipt. Raw incoming rows always win and establish latest alone.
          if (hasCredibleLatest(captured)) {
            for (const receipt of state.confirmed) {
              if (captured.entries.some((row) => row.id === receipt.id)) continue;
              const anchor = effectiveConfirmedRow(previous, receipt);
              if (anchor !== receipt && compareTime(anchor.timestamp, receipt.timestamp) !== 0 &&
                  compareTime(anchor.timestamp, captured.latest.timestamp) <= 0) {
                captured.entries.push(anchor);
              }
            }
          }
        }
        return true;
      });
    },
    async enqueue(userId, event) {
      const captured = captureEvent(event);
      return transact(userId, (state) => {
        if (!state.snapshot) throw new Error('A verified snapshot is required');
        const duplicate = state.pending.find((item) => sameUuid(item.event.request_id, captured.request_id));
        if (duplicate) {
          if (EVENT_KEYS.some((key) => duplicate.event[key] !== captured[key])) {
            throw new Error('Request ID already has a different captured payload');
          }
          return false;
        }
        const confirmed = findConfirmed(state, captured.request_id);
        if (confirmed) {
          // The minimized confirmed row no longer contains GPS fields; matching
          // visible fields make this a no-op, never a new punch or overwrite.
          if (confirmed.entry_type !== captured.entry_type || compareTime(confirmed.timestamp, captured.timestamp) !== 0) {
            throw new Error('Request ID already has a different confirmed payload');
          }
          return false;
        }
        if (state.pending[0]?.conflict) throw new Error('Pending attendance conflict requires review');
        const previous = state.pending.length ? state.pending[state.pending.length - 1].event : latestConfirmed(state);
        if ((!previous && captured.entry_type === 'salida') || (previous && previous.entry_type === captured.entry_type)) {
          throw new Error('Punches must alternate; salida requires a previous entrada');
        }
        if (previous && compareTime(captured.timestamp, previous.timestamp) <= 0) {
          throw new Error('Timestamp must be strictly increasing');
        }
        state.pending.push({ event: captured, conflict: null });
        return true;
      });
    },
    async acknowledge(userId, requestId, serverId) {
      requireUuid(requestId);
      requireId(serverId);
      return transact(userId, (state) => {
        const head = headFor(state, requestId);
        if (head.conflict !== null) throw new Error('Cannot acknowledge a conflict');
        const { entry_type, timestamp, request_id } = head.event;
        state.confirmed.push({ id: serverId, entry_type, timestamp, request_id });
        state.pending.shift();
        return true;
      });
    },
    async markConflict(userId, requestId, reason) {
      requireUuid(requestId);
      requireName(reason, 'conflict reason');
      return transact(userId, (state) => {
        const head = headFor(state, requestId);
        if (head.conflict !== null) {
          if (head.conflict !== reason) throw new Error('Conflict reason cannot change');
          return false;
        }
        head.conflict = reason;
        return true;
      });
    },
  };
}
