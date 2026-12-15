// One dashboard capture or retry at a time, including across remounts.
let workOwner = null;
const unlockListeners = new Set();

export const isAttendanceWorkBusy = () => workOwner !== null;

export const tryAcquireAttendanceWork = () => {
    if (workOwner) return null;
    const owner = {};
    workOwner = owner;
    return () => {
        if (workOwner !== owner) return;
        workOwner = null;
        for (const listener of [...unlockListeners]) listener();
    };
};

const onUnlock = listener => {
    unlockListeners.add(listener);
    return () => unlockListeners.delete(listener);
};

export const ATTENDANCE_RETRY_INTERVAL_MS = 10000;
const MAX_PER_RETRY = 20;
const eligible = pending => Boolean(pending[0] && !pending[0].conflict);

// The queue owns FIFO, request identity and confirmation. This coordinator only
// decides when it is safe to call it and when the dashboard can be refreshed.
export const createAttendanceRetry = ({
    userId, queue, active, isCurrent, refresh, onPending, onBusy, onError,
    interval = ATTENDANCE_RETRY_INTERVAL_MS, setTimer = setTimeout, cancelTimer = clearTimeout,
}) => {
    let stopped = false;
    let foreground = active;
    let pending = [];
    let running = false;
    let timer = null;
    let unsubscribe = null;
    let reloadRequested = false;
    // An explicit request waiting for the lock must not be consumed as a reload.
    let explicitRequested = false;
    let attemptController = null;
    let attemptExplicit = false;
    const current = () => !stopped && isCurrent();

    const clearTimer = () => {
        if (timer !== null) cancelTimer(timer);
        timer = null;
    };
    const schedule = () => {
        if (current() && foreground && eligible(pending) && !running && !unsubscribe) {
            if (timer === null) {
                timer = setTimer(() => {
                    timer = null;
                    void retry();
                }, interval);
            }
        } else {
            clearTimer();
        }
    };
    const setPending = value => {
        pending = value;
        schedule();
    };
    const report = error => {
        if (current()) onError(error);
    };
    const takeRequested = () => {
        const queued = { reload: reloadRequested, explicit: explicitRequested };
        reloadRequested = false;
        explicitRequested = false;
        return queued;
    };

    const retry = async ({ reload = false, explicit = false } = {}) => {
        if (!current()) return;
        if (running) {
            reloadRequested ||= reload;
            explicitRequested ||= explicit;
            return;
        }
        const release = tryAcquireAttendanceWork();
        if (!release) {
            if (reload || explicit) {
                reloadRequested ||= reload;
                explicitRequested ||= explicit;
                if (!unsubscribe) {
                    unsubscribe = onUnlock(() => {
                        unsubscribe?.();
                        unsubscribe = null;
                        void retry(takeRequested());
                    });
                }
            } else {
                schedule();
            }
            return;
        }

        clearTimer();
        running = true;
        const controller = new AbortController();
        attemptController = controller;
        attemptExplicit = explicit;
        if ((!explicit && !foreground) || !current()) controller.abort();
        const canSubmit = () => current() && (explicit || foreground) && !controller.signal.aborted;
        onBusy(true);
        let sent = 0;
        let lastConfirmed = null;
        try {
            let state;
            try {
                state = await queue.read(userId);
            } catch (error) {
                report(error);
            }
            if (!current()) return;

            while (canSubmit() && state && eligible(state.pending) && sent < MAX_PER_RETRY) {
                const head = state.pending[0].event;
                let result;
                try {
                    // Recheck after queue and auth awaits, immediately before
                    // submission; a request already sent keeps its outcome.
                    result = await queue.drain(userId, {
                        limit: 1,
                        signal: controller.signal,
                        canSubmit,
                    });
                } catch (error) {
                    report(error);
                    break;
                }
                if (!current()) return;
                if (result.sent > 0) {
                    sent += result.sent;
                    lastConfirmed = head;
                }
                try {
                    state = await queue.read(userId);
                } catch (error) {
                    report(error);
                    break;
                }
                if (!current() || result.sent === 0) break;
            }
            if (!current()) return;

            // Automatic failed attempts do not reload the dashboard/reminders.
            // Manual, mount, resume and queued realtime changes still reload.
            const shouldReload = reload || (reloadRequested && !explicitRequested);
            if (!explicitRequested) reloadRequested = false;
            if (shouldReload || sent > 0) await refresh({ updateReminders: shouldReload, lastConfirmed });
            if (!current()) return;
            try {
                state = await queue.read(userId);
                if (current()) {
                    pending = state.pending;
                    onPending(pending);
                }
            } catch (error) {
                report(error);
            }
        } catch (error) {
            report(error);
        } finally {
            if (attemptController === controller) {
                attemptController = null;
                attemptExplicit = false;
            }
            running = false;
            if (current()) onBusy(false);
            release();
            if (current() && (reloadRequested || explicitRequested)) {
                void retry(takeRequested());
            } else {
                schedule();
            }
        }
    };

    return {
        retry,
        setPending,
        setActive(value) {
            foreground = value;
            if (!value) {
                if (!attemptExplicit) attemptController?.abort();
                clearTimer();
            } else void retry({ reload: true });
        },
        stop() {
            stopped = true;
            attemptController?.abort();
            clearTimer();
            unsubscribe?.();
            unsubscribe = null;
        },
    };
};
