import { useEffect, useState, useRef } from 'react';
import { View, Text, TouchableOpacity, Image, StyleSheet, ScrollView, AppState } from 'react-native';
import BackgroundBlur from '../components/BackgroundBlur';
import { useAuth } from '../context/AuthContext';
import { supabase } from '../config/supabase';
import { formatDate, formatTime, isToday } from '../utils/helpers';
import { registerForPushNotificationsAsync, scheduleClockOutReminder, cancelAllNotifications } from '../utils/notifications';
import { getCurrentLocation, getLocationErrorMessage } from '../utils/location';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { loadDashboardEntries, submitOnlinePunch } from '../utils/attendanceRequest';
import { buildSnapshot, createAttendanceQueue, effectiveConfirmedRow, sameAttendanceRow } from '../utils/attendanceQueue';
import { createAttendanceRetry, isAttendanceWorkBusy, tryAcquireAttendanceWork } from '../utils/attendanceRetry';
import CustomAlert from '../components/CustomAlert';

const UserDashboard = () => {
    const { user: authUser, profile, signOut } = useAuth();
    const [todayTurns, setTodayTurns] = useState([]);
    const [lastEntry, setLastEntry] = useState(null);
    const [loading, setLoading] = useState(false);
    const [initialLoading, setInitialLoading] = useState(true);
    const [entriesError, setEntriesError] = useState(false);
    const [pendingPunches, setPendingPunches] = useState([]);
    const [syncing, setSyncing] = useState(false);
    const [viewUserId, setViewUserId] = useState(authUser?.id);
    const isClocking = useRef(false); // Bloqueo síncrono para evitar doble clic ultra rápido
    const todayTurnsRef = useRef([]); // Ref sincronizada para evitar lecturas obsoletas (stale closures)
    const loadGeneration = useRef(0);
    const handleFichajeRef = useRef(null);
    const retryRef = useRef(null);
    const captureAttemptRef = useRef(null);
    const deferredRealtimeRef = useRef(null);
    const verifiedViewRef = useRef(false);
    const expectedConfirmationRef = useRef(null);
    const sessionRef = useRef({ id: authUser?.id, epoch: 0, mounted: false });
    if (sessionRef.current.id !== authUser?.id) {
        sessionRef.current.id = authUser?.id;
        sessionRef.current.epoch += 1;
        loadGeneration.current += 1;
    }
    const sessionEpoch = sessionRef.current.epoch;
    const isCurrentSession = () => sessionRef.current.mounted &&
        sessionRef.current.id === authUser?.id && sessionRef.current.epoch === sessionEpoch;

    // Estado para Alerta Personalizada
    const [alertConfig, setAlertConfig] = useState({
        visible: false,
        title: '',
        message: '',
        type: 'info',
        onConfirm: null,
        confirmText: 'Confirmar'
    });

    const showAlert = (title, message, type = 'info', onConfirm = null, confirmText = 'Confirmar', options = {}) => {
        if (!isCurrentSession()) return;
        setAlertConfig({
            visible: true,
            title,
            message,
            type,
            onConfirm,
            confirmText,
            ...options
        });
    };

    useEffect(() => {
        const effectToken = {};
        sessionRef.current.mounted = true;
        sessionRef.current.effectToken = effectToken;
        const isCurrentEffect = () => isCurrentSession() && sessionRef.current.effectToken === effectToken;
        setViewUserId(authUser?.id);
        setTodayTurns([]);
        todayTurnsRef.current = [];
        setLastEntry(null);
        pendingRef.current = [];
        setPendingPunches([]);
        expectedConfirmationRef.current = null;
        deferredRealtimeRef.current = null;
        verifiedViewRef.current = false;
        setEntriesError(false);
        setInitialLoading(true);
        setLoading(false);
        setSyncing(false);
        setAlertConfig(previous => ({ ...previous, visible: false, onConfirm: null }));
        setupNotifications();

        const retry = createAttendanceRetry({
            userId: authUser?.id,
            queue: getQueue(),
            active: AppState.currentState === 'active',
            setTimer: setTimeout,
            cancelTimer: clearTimeout,
            isCurrent: isCurrentEffect,
            refresh: ({ updateReminders, lastConfirmed }) => loadTodayEntries(updateReminders, lastConfirmed, true),
            onPending: applyPendingView,
            onBusy: busy => {
                if (busy) loadGeneration.current += 1;
                setSyncing(busy);
            },
            onError: error => console.error('No se pudo sincronizar la cola de fichajes:', error),
        });
        retryRef.current = retry;
        void retry.retry({ reload: true });

        // En móviles solo se reintenta automáticamente mientras está en primer plano.
        const subscription = AppState.addEventListener('change', nextAppState => {
            if (isCurrentEffect()) retry.setActive(nextAppState === 'active');
        });

        const channelConfig = {
            event: '*',
            schema: 'public',
            table: 'time_entries',
            ...(authUser?.id ? { filter: `user_id=eq.${authUser.id}` } : {})
        };

        const channel = supabase
            .channel(`public:time_entries:${authUser?.id || 'current'}`)
            .on('postgres_changes', channelConfig, () => {
                if (!isCurrentEffect()) return;
                if (isClocking.current) {
                    // Coalescer los cambios hasta que la captura libere el bloqueo,
                    // incluso si la ubicación falla o cambia la sesión.
                    deferredRealtimeRef.current = () => {
                        if (!isCurrentEffect()) return;
                        if (isAttendanceWorkBusy()) void retry.retry({ reload: true });
                        else void loadTodayEntries();
                    };
                } else if (!isAttendanceWorkBusy()) {
                    void loadTodayEntries();
                } else {
                    // No perder cambios realtime mientras un reintento tiene el bloqueo.
                    void retry.retry({ reload: true });
                }
            })
            .subscribe();

        return () => {
            if (sessionRef.current.effectToken === effectToken) {
                sessionRef.current.mounted = false;
                sessionRef.current.effectToken = null;
            }
            loadGeneration.current += 1;
            if (captureAttemptRef.current?.effectToken === effectToken) {
                captureAttemptRef.current.controller.abort();
            }
            retry.stop();
            if (retryRef.current === retry) retryRef.current = null;
            subscription.remove();
            supabase.removeChannel(channel);
        };
    }, [authUser?.id]);

    const setupNotifications = async () => {
        await registerForPushNotificationsAsync();
    };

    // Cola offline: se crea una vez por montaje sobre el mismo almacenamiento
    // que usa la sesión de Supabase.
    const queueRef = useRef(null);
    const pendingRef = useRef([]);
    const getQueue = () => {
        if (!queueRef.current) {
            queueRef.current = createAttendanceQueue({ storage: AsyncStorage, supabase });
        }
        return queueRef.current;
    };

    const applyPendingView = pending => {
        if (!isCurrentSession()) return;
        pendingRef.current = pending;
        setPendingPunches(pending);
        retryRef.current?.setPending(pending);
    };

    const syncPendingView = async userId => {
        const generation = loadGeneration.current;
        if (!userId) return;
        try {
            const state = await getQueue().read(userId);
            if (isCurrentSession() && generation === loadGeneration.current) applyPendingView(state.pending);
        } catch (error) {
            if (isCurrentSession()) console.error('No se pudo leer la cola de fichajes:', error);
        }
    };

    const loadTodayEntries = async (updateReminders = true, lastConfirmed = null, ownedByRetry = false) => {
        if (!isCurrentSession()) return false;
        const generation = ++loadGeneration.current;
        if (lastConfirmed) expectedConfirmationRef.current = lastConfirmed;
        const expectedRef = expectedConfirmationRef.current;
        const isCurrentLoad = () => isCurrentSession() && generation === loadGeneration.current;
        try {
            const { today: todayData, previous: prevData } = await loadDashboardEntries(supabase);
            if (!isCurrentLoad()) return false;
            const signedInId = authUser?.id;
            const localState = signedInId ? await getQueue().read(signedInId) : null;
            if (!isCurrentLoad()) return false;
            // El último confirmado también sobrevive a un remontaje o cambio de cuenta.
            const receipts = localState?.confirmed || [];
            const effectiveReceipts = receipts.map(row => effectiveConfirmedRow(localState.snapshot, row));
            const newestLocal = effectiveReceipts.reduce((latest, row) =>
                !latest || Date.parse(row.timestamp) > Date.parse(latest.timestamp) ? row : latest, null);
            const refReceipt = receipts.find(row => typeof expectedRef?.request_id === 'string' &&
                row.request_id.toLowerCase() === expectedRef.request_id.toLowerCase());
            const effectiveRef = refReceipt ? effectiveConfirmedRow(localState.snapshot, refReceipt) : expectedRef;
            const expected = newestLocal && (!effectiveRef || Date.parse(newestLocal.timestamp) > Date.parse(effectiveRef.timestamp))
                ? newestLocal : effectiveRef;

            // No habilitar un segundo fichaje si una lectura aún no refleja lo confirmado.
            if (expected) {
                const rows = [...(prevData || []), ...(todayData || [])];
                const expectedTime = Date.parse(expected.timestamp);
                const latestTime = rows.reduce((latest, row) => {
                    const time = Date.parse(row.timestamp);
                    return Number.isFinite(time) ? Math.max(latest, time) : latest;
                }, -Infinity);
                const represented = rows.some(row => typeof row.request_id === 'string' &&
                    row.request_id.toLowerCase() === expected.request_id.toLowerCase());
                // Keep the receipt immutable for replay, but let a validated
                // view of that same server row account for an edited timestamp.
                const receipt = (localState?.confirmed || []).find(row =>
                    typeof expected.request_id === 'string' &&
                    row.request_id.toLowerCase() === expected.request_id.toLowerCase());
                const corrected = receipt && rows.some(row => sameAttendanceRow(receipt, row) &&
                    Number.isFinite(Date.parse(row.timestamp)) && Date.parse(row.timestamp) !== expectedTime);
                if ((latestTime < expectedTime && !corrected) || (latestTime === expectedTime && !represented)) {
                    throw new Error('La lectura todavía no refleja el fichaje confirmado.');
                }
            }

            // Procesar turnos del día
            const turns = [];
            let currentTurn = null;
            let lastFoundEntry = null;

            (todayData || []).forEach(entry => {
                if (entry.entry_type === 'entrada') {
                    if (currentTurn) turns.push(currentTurn); // Si ya había uno abierto, lo cerramos como incompleto
                    currentTurn = { entrada: entry, salida: null };
                } else if (entry.entry_type === 'salida') {
                    if (currentTurn) {
                        currentTurn.salida = entry;
                        turns.push(currentTurn);
                        currentTurn = null;
                    }
                }
                lastFoundEntry = entry;
            });

            if (currentTurn) turns.push(currentTurn);

            // Si no hay fichajes hoy, conservamos el último previo para detectar salidas olvidadas.
            if (!lastFoundEntry && prevData.length > 0) lastFoundEntry = prevData[0];

            // Un snapshot legible habilita la cola local en este dispositivo.
            // Si no se puede leer, el fichaje offline queda deshabilitado.
            let localPending = null;
            if (signedInId) {
                try {
                    const snapshot = buildSnapshot([...(prevData || []), ...(todayData || [])]);
                    const applied = snapshot && await getQueue().refresh(signedInId, snapshot, { isCurrent: isCurrentLoad });
                    if (!isCurrentLoad()) return false;
                    if (!applied) {
                        if (!verifiedViewRef.current) setEntriesError(true);
                        return false;
                    }
                    localPending = (await getQueue().read(signedInId)).pending;
                } catch (error) {
                    if (isCurrentLoad()) {
                        console.error('No se pudo guardar el snapshot de fichajes:', error);
                        if (!verifiedViewRef.current) setEntriesError(true);
                    }
                    return false;
                }
            }
            if (!isCurrentLoad()) return false;
            if (expectedConfirmationRef.current === expectedRef) expectedConfirmationRef.current = null;
            verifiedViewRef.current = true;
            todayTurnsRef.current = turns;
            setEntriesError(false);
            setTodayTurns(turns);
            setLastEntry(lastFoundEntry);
            if (localPending) applyPendingView(localPending);

            // Verificación de fichaje olvidado del día anterior (solo si no se está fichando ya)
            if (
                (ownedByRetry || !isAttendanceWorkBusy()) &&
                !isClocking.current &&
                lastFoundEntry &&
                lastFoundEntry.entry_type === 'entrada' &&
                !isToday(new Date(lastFoundEntry.timestamp))
            ) {
                const lastEntryDate = new Date(lastFoundEntry.timestamp);
                const correctiveExitDate = new Date(lastEntryDate);
                correctiveExitDate.setHours(23, 59, 59, 999);

                showAlert(
                    '📍 Fichaje Olvidado',
                    `No fichaste la salida el día ${formatDate(lastEntryDate)}.\n\nSe cerrará esa sesión automáticamente para que puedas iniciar hoy.`,
                    'warning',
                    () => handleFichajeRef.current?.('salida', correctiveExitDate),
                    'Entiendo',
                    { showCancelButton: false, cancelable: false }
                );
            }

            // Tras un resultado incierto o rechazado, actualizar sin añadir efectos nativos.
            if (updateReminders) {
                if (currentTurn && !currentTurn.salida) {
                    scheduleClockOutReminder();
                } else {
                    cancelAllNotifications();
                }
            }
            return true;
        } catch (error) {
            if (isCurrentLoad()) {
                console.error('Error cargando fichajes:', error);
                setEntriesError(true);
            }
            return false;
        } finally {
            if (isCurrentLoad()) setInitialLoading(false);
        }
    };

    const handleFichaje = async (type, customTimestamp = null) => {
        console.log('[fichaje] toque type=' + type + ' correctivo=' + Boolean(customTimestamp));
        // --- 1. GUARDIA ANTI-DOBLE CLIC SÍNCRONA (COMPONENTE + MÓDULO) ---
        // Usamos tanto un lock de módulo como un Ref para bloquear pulsaciones en el mismo milisegundo
        // incluso si el componente sufriera un re-montaje mientras espera la señal GPS.
        if (!isCurrentSession() || isClocking.current || loading || syncing || initialLoading || entriesError) {
            console.log('[fichaje] toque ignorado por guardia', 'session=' + isCurrentSession() + ' clocking=' + isClocking.current + ' loading=' + loading + ' syncing=' + syncing + ' initialLoading=' + initialLoading + ' entriesError=' + entriesError);
            return;
        }
        const releaseWork = tryAcquireAttendanceWork();
        if (!releaseWork) {
            console.log('[fichaje] toque ignorado: trabajo de fichaje ocupado');
            return;
        }
        console.log('[fichaje] inicio permitido');

        // La captura y todos los reintentos comparten el bloqueo de módulo.
        isClocking.current = true;
        loadGeneration.current += 1;
        setLoading(true);

        // Validaciones iniciales usando la Ref actualizada
        const currentTurns = todayTurnsRef.current;
        const serverIn = currentTurns.length > 0 && !currentTurns[currentTurns.length - 1].salida;
        const pending = pendingRef.current;
        const pendingHead = pending[0] || null;
        const pendingLast = pending.length > 0 ? pending[pending.length - 1].event : null;
        const currentlyIn = pendingLast ? pendingLast.entry_type === 'entrada' : serverIn;
        let captureAttempt = null;

        try {
            // Validaciones iniciales (dentro del try para asegurar que el finally libere el bloqueo)
            if (pendingHead && pendingHead.conflict) {
                showAlert('⚠️ Fichaje pendiente en conflicto', 'Tienes un fichaje sin resolver que impide registrar otro. Consulta con tu responsable antes de continuar.', 'warning');
                return;
            }
            if (type === 'entrada' && currentlyIn) {
                showAlert('💡 Aviso', 'Ya estás dentro de un turno. Debes fichar salida primero.', 'info');
                return;
            }

            if (type === 'salida' && !currentlyIn && !customTimestamp) {
                showAlert('💡 Aviso', 'No tienes ninguna entrada activa para cerrar.', 'info');
                return;
            }

            // --- GEOLOCALIZACIÓN ---
            // Solo pedimos ubicación si no es un fichaje correctivo automático
            let locationData = {};
            if (!customTimestamp) {
                try {
                    console.log('[fichaje] pidiendo ubicacion');
                    const loc = await getCurrentLocation({ allowTimeoutWithoutPosition: true });
                    console.log('[fichaje] ubicacion obtenida', loc.latitude === null ? 'sin_coordenadas_timeout' : 'con_coordenadas accuracy=' + loc.accuracy);
                    locationData = {
                        latitude: loc.latitude,
                        longitude: loc.longitude,
                        accuracy: loc.accuracy,
                        device_type: loc.device_type,
                    };
                } catch (locError) {
                    console.log('[fichaje] ubicacion fallo', locError?.message ?? String(locError));
                    // Solo el plazo de posición vencido permite continuar sin coordenadas.
                    showAlert(
                        '📍 Ubicación Requerida',
                        getLocationErrorMessage(locError.message),
                        'warning',
                        null,
                        'Entendido',
                        { showCancelButton: false }
                    );
                    return; // El bloque finally libera ambos bloqueos.
                }
            }
            // --- FIN GEOLOCALIZACIÓN ---
            console.log('[fichaje] continuando tras ubicacion', customTimestamp ? 'correctivo' : 'normal');
            if (!isCurrentSession()) return;

            let result = null;
            if (customTimestamp) {
                try {
                    result = await submitOnlinePunch({ supabase, type, customTimestamp, locationData });
                } catch (error) {
                    showAlert('❌ Ups...', 'No se pudo verificar la sesión o los fichajes. No se envió el fichaje; inténtalo de nuevo.', 'error');
                    return;
                }
                if (!isCurrentSession()) return;
            } else {
                // El fichaje se guarda antes de la red; solo se cancela al terminar esta sesión.
                captureAttempt = { effectToken: sessionRef.current.effectToken, controller: new AbortController() };
                captureAttemptRef.current = captureAttempt;
                const isCurrentCapture = () => isCurrentSession() && captureAttemptRef.current === captureAttempt &&
                    sessionRef.current.effectToken === captureAttempt.effectToken;
                const captured = await getQueue().capture(authUser?.id, {
                    type,
                    location: locationData,
                    gpsTimeout: locationData.latitude === null,
                }, { signal: captureAttempt.controller.signal });
                if (!isCurrentCapture()) return;
                await syncPendingView(authUser?.id);
                if (!isCurrentCapture()) return;

                if (captured.status === 'pending') {
                    showAlert('📥 Fichaje guardado', 'Se ha guardado en tu teléfono. Esperá a tener conexión: se enviará solo. No hace falta repetirlo.', 'info');
                    await loadTodayEntries(false);
                    return;
                }
                if (captured.status === 'conflict') {
                    showAlert('⚠️ Fichaje con conflicto', 'Se ha guardado en tu teléfono, pero el servidor lo ha rechazado por tu turno actual. No se resolverá solo: consulta con tu responsable.', 'warning');
                    await loadTodayEntries(false);
                    return;
                }
                if (captured.status === 'blocked' || captured.status === 'invalid') {
                    showAlert('💡 Aviso', 'Ya hay un fichaje pendiente que impide registrar este. Esperá a que se envíe, o revisá tus fichajes sin confirmar, antes de continuar.', 'info');
                    return;
                }
                if (captured.status === 'rejected') {
                    showAlert('📥 Fichaje guardado sin enviar', 'Se ha guardado en tu teléfono, pero el servidor todavía no lo aceptó. Esperá a tener conexión: se reintentará solo. Si el aviso sigue apareciendo, avisá a tu responsable.', 'warning');
                    await loadTodayEntries(false);
                    return;
                }
                if (captured.status !== 'confirmed') {
                    showAlert('⚠️ Sin verificación', 'No se pudo comprobar tu estado de fichajes en este dispositivo. Conéctate a internet y reintenta antes de fichar.', 'warning');
                    return;
                }
                result = { status: 'confirmed' };
            }
            if (result.status === 'already-in' || result.status === 'already-out' || result.status === 'corrective-closed') {
                if (result.status === 'already-in') {
                    showAlert('💡 Aviso', 'Ya tienes una entrada activa registrada.', 'info');
                } else if (result.status === 'already-out') {
                    showAlert('💡 Aviso', 'La salida de este turno ya ha sido registrada.', 'info');
                }
                await loadTodayEntries();
                return;
            }
            if (result.status === 'rejected') {
                showAlert('⚠️ Fichaje rechazado', 'El servidor ha rechazado este intento: no se registró. Revisa tus turnos o consulta con tu responsable.', 'warning');
                await loadTodayEntries(false);
                return;
            }
            if (result.status === 'unknown') {
                showAlert('⚠️ Fichaje sin confirmar', 'No se pudo confirmar este intento; podría registrarse más tarde. Comprueba tus turnos y consulta con tu responsable antes de volver a fichar.', 'warning');
                await loadTodayEntries(false);
                return;
            }
            if (result.status !== 'confirmed') throw new Error('Respuesta inesperada al fichar.');

            const confirmation = locationData.latitude === null
                ? `Tu ${type} se registró sin ubicación porque el GPS tardó demasiado.`
                : `Tu ${type} ha sido registrada con éxito.`;
            showAlert('✨ ¡Excelente!', confirmation, 'success');
            if (type === 'salida') {
                try {
                    await cancelAllNotifications();
                } catch (error) {
                    console.error('No se pudo cancelar el recordatorio:', error);
                }
            }
            if (isCurrentSession()) await loadTodayEntries(); // No liberar el bloqueo antes de refrescar.
        } catch (error) {
            showAlert('❌ Ups...', `Hubo un inconveniente: ${error.message}`, 'error');
        } finally {
            console.log('[fichaje] fin: liberando bloqueo');
            if (captureAttemptRef.current === captureAttempt) captureAttemptRef.current = null;
            if (isCurrentSession()) setLoading(false);
            isClocking.current = false;
            const deferredRealtime = deferredRealtimeRef.current;
            deferredRealtimeRef.current = null;
            releaseWork();
            deferredRealtime?.();
        }
    };

    // El diálogo correctivo puede confirmarse después de que termine una recarga.
    handleFichajeRef.current = handleFichaje;

    // No mostrar datos de otra cuenta durante el cambio de sesión.
    const sameViewUser = viewUserId === authUser?.id;
    const visibleTurns = sameViewUser ? todayTurns : [];
    const visiblePending = sameViewUser ? pendingPunches : [];
    // El último fichaje pendiente manda sobre lo que el servidor ya conoce.
    const pendingHead = visiblePending[0] || null;
    const pendingLastPunch = visiblePending.length > 0 ? visiblePending[visiblePending.length - 1].event : null;
    const pendingBlocked = Boolean(pendingHead && pendingHead.conflict);
    const effectiveIn = pendingLastPunch
        ? pendingLastPunch.entry_type === 'entrada'
        : visibleTurns.length > 0 && !visibleTurns[visibleTurns.length - 1].salida;
    const actionsLocked = !sameViewUser || pendingBlocked || loading || syncing || initialLoading || entriesError;

    return (
        <BackgroundBlur>
            <View style={styles.headerWrapper}>
                <View style={styles.headerContainer}>
                    <View style={styles.headerContent}>
                        <Image
                            source={require('../../assets/logoblanco.png')}
                            style={styles.logo}
                            resizeMode="contain"
                        />
                        <View style={styles.userInfo}>
                            <Text style={styles.welcomeText}>¡Bienvenido,</Text>
                            <Text style={styles.userName}>{profile?.full_name || 'Usuario'}!</Text>
                            <Text style={styles.dateText}>{formatDate(new Date())}</Text>
                        </View>
                        <TouchableOpacity onPress={signOut} style={styles.logoutButton}>
                            <Text style={styles.logoutText}>Salir</Text>
                        </TouchableOpacity>
                    </View>
                </View>
            </View>

            <View style={styles.container}>
                <ScrollView
                    showsVerticalScrollIndicator={false}
                    contentContainerStyle={{ paddingBottom: 40 }}
                >
                    <View style={styles.statusCard}>
                        <Text style={styles.cardTitle}>Tus Turnos de Hoy</Text>

                        {entriesError ? (
                            <Text style={[styles.statusLabel, { textAlign: 'center', marginTop: 10 }]}>
                                No se pudieron actualizar tus fichajes. Reintenta la carga antes de fichar.
                            </Text>
                        ) : visibleTurns.length === 0 ? (
                            <Text style={[styles.statusLabel, { textAlign: 'center', marginTop: 10 }]}>
                                No hay registros para hoy
                            </Text>
                        ) : (
                            visibleTurns.map((turn, index) => (
                                <View key={index} style={[styles.turnRow, index > 0 && styles.turnBorder]}>
                                    <View style={styles.statusItem}>
                                        <Text style={styles.statusLabel}>Entrada {visibleTurns.length > 1 ? `#${index + 1}` : ''}</Text>
                                        <Text style={[styles.statusTime, styles.textSuccess]}>
                                            {formatTime(new Date(turn.entrada.timestamp))}
                                        </Text>
                                    </View>
                                    <View style={styles.divider} />
                                    <View style={styles.statusItem}>
                                        <Text style={styles.statusLabel}>Salida {visibleTurns.length > 1 ? `#${index + 1}` : ''}</Text>
                                        <Text style={[styles.statusTime, turn.salida ? styles.textError : styles.textGray]}>
                                            {turn.salida ? formatTime(new Date(turn.salida.timestamp)) : '--:--'}
                                        </Text>
                                    </View>
                                </View>
                            ))
                        )}
                    </View>

                    {visiblePending.length > 0 && (
                        <View style={{ alignItems: 'center' }}>
                            <View style={{
                                width: '100%',
                                maxWidth: 450,
                                marginBottom: 12,
                                padding: 12,
                                borderRadius: 12,
                                backgroundColor: 'rgba(245, 158, 11, 0.12)',
                                borderWidth: 1,
                                borderColor: 'rgba(245, 158, 11, 0.45)'
                            }}>
                                <Text style={{ color: '#f59e0b', fontWeight: '700', fontSize: 13, marginBottom: 6 }}>
                                    {visiblePending.length === 1 ? '1 fichaje sin confirmar' : `${visiblePending.length} fichajes sin confirmar`}
                                </Text>
                                {visiblePending.map(item => (
                                    <Text key={item.event.request_id} style={{ color: '#e5e7eb', fontSize: 12, marginTop: 2 }}>
                                        {`${item.event.entry_type === 'entrada' ? 'Entrada' : 'Salida'} ${formatTime(new Date(item.event.timestamp))}${item.conflict ? ' · requiere revisión' : ' · esperando conexión'}`}
                                    </Text>
                                ))}
                                {pendingBlocked ? (
                                    <Text style={{ color: '#f59e0b', fontSize: 12, marginTop: 8 }}>
                                        Este fichaje requiere revisión. Consulta con tu responsable.
                                    </Text>
                                ) : (
                                    <TouchableOpacity
                                        onPress={() => { void retryRef.current?.retry({ reload: true, explicit: true }); }}
                                        disabled={loading || syncing || initialLoading}
                                        style={{ marginTop: 10, opacity: loading || syncing || initialLoading ? 0.5 : 1 }}
                                    >
                                        <Text style={{ color: '#f59e0b', fontWeight: '700', fontSize: 12 }}>
                                            REINTENTAR SINCRONIZACIÓN
                                        </Text>
                                    </TouchableOpacity>
                                )}
                            </View>
                        </View>
                    )}

                    <View style={styles.actionsContainer}>
                        {entriesError && (
                            <TouchableOpacity
                                onPress={() => { setInitialLoading(true); void retryRef.current?.retry({ reload: true, explicit: true }); }}
                                disabled={loading || syncing || initialLoading}
                                style={[styles.actionButton, styles.btnError]}
                            >
                                <Text style={styles.actionButtonTitle}>REINTENTAR CARGA</Text>
                            </TouchableOpacity>
                        )}
                        <TouchableOpacity
                            onPress={() => handleFichaje('entrada')}
                            disabled={actionsLocked || effectiveIn}
                            style={[
                                styles.actionButton,
                                styles.btnSuccess,
                                (actionsLocked || effectiveIn) && styles.btnDisabled
                            ]}
                        >
                            <Text style={styles.actionButtonTitle}>FICHAR ENTRADA</Text>
                            <Text style={styles.actionButtonSub}>Iniciar nuevo turno</Text>
                        </TouchableOpacity>

                        <TouchableOpacity
                            onPress={() => handleFichaje('salida')}
                            disabled={actionsLocked || !effectiveIn}
                            style={[
                                styles.actionButton,
                                styles.btnError,
                                (actionsLocked || !effectiveIn) && styles.btnDisabled
                            ]}
                        >
                            <Text style={styles.actionButtonTitle}>FICHAR SALIDA</Text>
                            <Text style={styles.actionButtonSub}>Finalizar turno actual</Text>
                        </TouchableOpacity>
                    </View>
                </ScrollView>
            </View>

            <CustomAlert
                {...alertConfig}
                visible={sameViewUser && alertConfig.visible}
                onClose={() => setAlertConfig(prev => ({ ...prev, visible: false }))}
            />
        </BackgroundBlur>
    );
};


const styles = StyleSheet.create({
    container: {
        flex: 1,
        paddingTop: 170,
        paddingHorizontal: 24
    },
    headerWrapper: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        zIndex: 100,
        alignItems: 'center', // Centra el headerContainer en Web
    },
    headerContainer: {
        width: '100%',
        backgroundColor: 'rgba(0, 0, 0, 0.5)',
        paddingTop: 60,
        paddingBottom: 10,
    },
    headerContent: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 24,
        width: '100%',
        maxWidth: 500,
        alignSelf: 'center',
    },
    logo: {
        width: 60,
        height: 60,
        borderRadius: 12,
        marginRight: 16
    },
    userInfo: {
        flex: 1
    },
    welcomeText: {
        color: 'rgba(255,255,255,0.8)',
        fontSize: 16,
        fontFamily: 'Comic Sans MS'
    },
    userName: {
        color: 'white',
        fontSize: 22,
        fontFamily: 'Comic Sans MS-Bold'
    },
    dateText: {
        color: 'rgba(255,255,255,0.6)',
        fontSize: 14,
        marginTop: 4,
        fontFamily: 'Comic Sans MS'
    },
    statusCard: {
        backgroundColor: 'rgba(255,255,255,0.9)',
        borderRadius: 20,
        padding: 20,
        marginBottom: 24,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.1,
        shadowRadius: 4,
        elevation: 3,
        maxWidth: 450,
        width: '100%',
        alignSelf: 'center',
    },
    cardTitle: {
        fontSize: 18,
        color: '#374151',
        marginBottom: 16,
        textAlign: 'center',
        fontFamily: 'Comic Sans MS-Bold'
    },
    row: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center'
    },
    turnRow: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        paddingVertical: 12,
    },
    turnBorder: {
        borderTopWidth: 1,
        borderTopColor: '#E5E7EB',
        marginTop: 8,
    },
    statusItem: {
        flex: 1,
        alignItems: 'center'
    },
    divider: {
        width: 1,
        height: 40,
        backgroundColor: '#E5E7EB',
        marginHorizontal: 16
    },
    statusLabel: {
        fontSize: 14,
        color: '#6B7280',
        marginBottom: 4,
        fontFamily: 'Comic Sans MS'
    },
    statusTime: {
        fontSize: 24,
        fontFamily: 'Comic Sans MS-Bold'
    },
    textSuccess: {
        color: '#10B981'
    },
    textError: {
        color: '#EF4444'
    },
    textGray: {
        color: '#9CA3AF'
    },
    actionsContainer: {
        paddingTop: 20,
        paddingBottom: 40,
        alignItems: 'center'
    },
    actionButton: {
        paddingVertical: 24,
        borderRadius: 16,
        alignItems: 'center',
        marginBottom: 16,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.2,
        shadowRadius: 5,
        elevation: 6,
        width: '100%',
        maxWidth: 450,
        alignSelf: 'center',
    },
    btnSuccess: {
        backgroundColor: '#10B981'
    },
    btnError: {
        backgroundColor: '#EF4444'
    },
    btnDisabled: {
        backgroundColor: '#9CA3AF',
        opacity: 0.6
    },
    actionButtonTitle: {
        color: 'white',
        fontSize: 20,
        marginBottom: 4,
        fontFamily: 'Comic Sans MS-Bold'
    },
    actionButtonSub: {
        color: 'rgba(255,255,255,0.9)',
        fontSize: 14,
        fontFamily: 'Comic Sans MS'
    },
    logoutButton: {
        alignItems: 'center',
        backgroundColor: 'rgba(255,255,255,0.2)',
        borderRadius: 16,
        paddingVertical: 6,
        paddingHorizontal: 12,
        marginBottom: 32,
    },
    logoutText: {
        color: 'rgba(255,255,255,0.7)',
        fontSize: 16,
        fontFamily: 'Comic Sans MS'
    },
});

export default UserDashboard;
