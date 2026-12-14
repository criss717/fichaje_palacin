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
import { buildSnapshot, createAttendanceQueue } from '../utils/attendanceQueue';
import CustomAlert from '../components/CustomAlert';

// Mutex a nivel de módulo: sobrevive a re-renderizados o re-montajes accidentales del componente
let isGlobalClockingInProgress = false;

const UserDashboard = () => {
    const { user: authUser, profile, signOut } = useAuth();
    const [todayTurns, setTodayTurns] = useState([]);
    const [lastEntry, setLastEntry] = useState(null);
    const [loading, setLoading] = useState(false);
    const [initialLoading, setInitialLoading] = useState(true);
    const [entriesError, setEntriesError] = useState(false);
    const [pendingPunches, setPendingPunches] = useState([]);
    const isClocking = useRef(false); // Bloqueo síncrono para evitar doble clic ultra rápido
    const todayTurnsRef = useRef([]); // Ref sincronizada para evitar lecturas obsoletas (stale closures)
    const loadGeneration = useRef(0);
    const handleFichajeRef = useRef(null);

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
        setupNotifications();
        loadTodayEntries();
        drainPending();

        // Escuchar cambios de estado de la app (Primer plano / Segundo plano)
        const subscription = AppState.addEventListener('change', nextAppState => {
            if (nextAppState === 'active' && !isGlobalClockingInProgress && !isClocking.current) {
                // Silenciosamente refrescamos los datos al volver a la app
                loadTodayEntries();
                drainPending();
            }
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
                if (!isGlobalClockingInProgress && !isClocking.current) {
                    loadTodayEntries();
                }
            })
            .subscribe();

        return () => {
            loadGeneration.current += 1;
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

    const syncPendingView = async userId => {
        if (!userId) {
            pendingRef.current = [];
            setPendingPunches([]);
            return;
        }
        try {
            const state = await getQueue().read(userId);
            pendingRef.current = state.pending;
            setPendingPunches(state.pending);
        } catch (error) {
            console.error('No se pudo leer la cola de fichajes:', error);
        }
    };

    const drainPending = async () => {
        const userId = authUser?.id;
        if (!userId || isGlobalClockingInProgress || isClocking.current) return;
        try {
            const result = await getQueue().drain(userId);
            await syncPendingView(userId);
            if (result.sent > 0) await loadTodayEntries(false);
        } catch (error) {
            console.error('No se pudo sincronizar la cola de fichajes:', error);
        }
    };

    const loadTodayEntries = async (updateReminders = true) => {
        const generation = ++loadGeneration.current;
        try {
            const { today: todayData, previous: prevData } = await loadDashboardEntries(supabase);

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

            if (generation !== loadGeneration.current) return false;
            todayTurnsRef.current = turns;
            setEntriesError(false);
            setTodayTurns(turns);
            setLastEntry(lastFoundEntry);

            // Un snapshot legible habilita la cola local en este dispositivo.
            // Si no se puede leer, el fichaje offline queda deshabilitado.
            const signedInId = authUser?.id;
            if (signedInId) {
                try {
                    const snapshot = buildSnapshot([...(prevData || []), ...(todayData || [])]);
                    if (snapshot && await getQueue().refresh(signedInId, snapshot)) {
                        await syncPendingView(signedInId);
                    }
                } catch (error) {
                    console.error('No se pudo guardar el snapshot de fichajes:', error);
                }
            }

            // Verificación de fichaje olvidado del día anterior (solo si no se está fichando ya)
            if (
                !isGlobalClockingInProgress &&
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
            console.error('Error cargando fichajes:', error);
            if (generation === loadGeneration.current) setEntriesError(true);
            return false;
        } finally {
            if (generation === loadGeneration.current) setInitialLoading(false);
        }
    };

    const handleFichaje = async (type, customTimestamp = null) => {
        // --- 1. GUARDIA ANTI-DOBLE CLIC SÍNCRONA (COMPONENTE + MÓDULO) ---
        // Usamos tanto un lock de módulo como un Ref para bloquear pulsaciones en el mismo milisegundo
        // incluso si el componente sufriera un re-montaje mientras espera la señal GPS.
        if (isGlobalClockingInProgress || isClocking.current || loading || initialLoading || entriesError) return;

        // Marcamos el bloqueo inmediatamente
        isGlobalClockingInProgress = true;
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
                    const loc = await getCurrentLocation({ allowTimeoutWithoutPosition: true });
                    locationData = {
                        latitude: loc.latitude,
                        longitude: loc.longitude,
                        accuracy: loc.accuracy,
                        device_type: loc.device_type,
                    };
                } catch (locError) {
                    // Solo el plazo de posición vencido permite continuar sin coordenadas.
                    showAlert(
                        '📍 Ubicación Requerida',
                        getLocationErrorMessage(locError.message),
                        'warning',
                        null,
                        'Entendido',
                        { showCancelButton: false }
                    );
                    return; // El bloque finally liberará loading, isClocking e isGlobalClockingInProgress
                }
            }
            // --- FIN GEOLOCALIZACIÓN ---

            let result = null;
            if (customTimestamp) {
                try {
                    result = await submitOnlinePunch({ supabase, type, customTimestamp, locationData });
                } catch (error) {
                    showAlert('❌ Ups...', 'No se pudo verificar la sesión o los fichajes. No se envió el fichaje; inténtalo de nuevo.', 'error');
                    return;
                }
            } else {
                // El fichaje se guarda en el teléfono antes de tocar la red.
                const captured = await getQueue().capture(authUser?.id, {
                    type,
                    location: locationData,
                    gpsTimeout: locationData.latitude === null,
                });
                await syncPendingView(authUser?.id);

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
            await loadTodayEntries(); // Esperamos a que cargue antes de liberar el bloqueo
        } catch (error) {
            showAlert('❌ Ups...', `Hubo un inconveniente: ${error.message}`, 'error');
        } finally {
            setLoading(false);
            isClocking.current = false; // Liberamos el bloqueo síncrono de instancia
            isGlobalClockingInProgress = false; // Liberamos el bloqueo síncrono de módulo
        }
    };

    // El diálogo correctivo puede confirmarse después de que termine una recarga.
    handleFichajeRef.current = handleFichaje;

    // El último fichaje pendiente manda sobre lo que el servidor ya conoce.
    const pendingHead = pendingPunches[0] || null;
    const pendingLastPunch = pendingPunches.length > 0 ? pendingPunches[pendingPunches.length - 1].event : null;
    const pendingBlocked = Boolean(pendingHead && pendingHead.conflict);
    const effectiveIn = pendingLastPunch
        ? pendingLastPunch.entry_type === 'entrada'
        : todayTurns.length > 0 && !todayTurns[todayTurns.length - 1].salida;
    const actionsLocked = pendingBlocked || loading || initialLoading || entriesError;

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
                        ) : todayTurns.length === 0 ? (
                            <Text style={[styles.statusLabel, { textAlign: 'center', marginTop: 10 }]}>
                                No hay registros para hoy
                            </Text>
                        ) : (
                            todayTurns.map((turn, index) => (
                                <View key={index} style={[styles.turnRow, index > 0 && styles.turnBorder]}>
                                    <View style={styles.statusItem}>
                                        <Text style={styles.statusLabel}>Entrada {todayTurns.length > 1 ? `#${index + 1}` : ''}</Text>
                                        <Text style={[styles.statusTime, styles.textSuccess]}>
                                            {formatTime(new Date(turn.entrada.timestamp))}
                                        </Text>
                                    </View>
                                    <View style={styles.divider} />
                                    <View style={styles.statusItem}>
                                        <Text style={styles.statusLabel}>Salida {todayTurns.length > 1 ? `#${index + 1}` : ''}</Text>
                                        <Text style={[styles.statusTime, turn.salida ? styles.textError : styles.textGray]}>
                                            {turn.salida ? formatTime(new Date(turn.salida.timestamp)) : '--:--'}
                                        </Text>
                                    </View>
                                </View>
                            ))
                        )}
                    </View>

                    {pendingPunches.length > 0 && (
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
                                    {pendingPunches.length === 1 ? '1 fichaje sin confirmar' : `${pendingPunches.length} fichajes sin confirmar`}
                                </Text>
                                {pendingPunches.map(item => (
                                    <Text key={item.event.request_id} style={{ color: '#e5e7eb', fontSize: 12, marginTop: 2 }}>
                                        {`${item.event.entry_type === 'entrada' ? 'Entrada' : 'Salida'} ${formatTime(new Date(item.event.timestamp))}${item.conflict ? ' · requiere revisión' : ' · esperando conexión'}`}
                                    </Text>
                                ))}
                            </View>
                        </View>
                    )}

                    <View style={styles.actionsContainer}>
                        {entriesError && (
                            <TouchableOpacity
                                onPress={() => { setInitialLoading(true); loadTodayEntries(); }}
                                disabled={loading || initialLoading}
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
