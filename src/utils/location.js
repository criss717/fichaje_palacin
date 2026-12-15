import * as Location from 'expo-location';
import { Platform } from 'react-native';

const POSITION_TIMEOUT_MS = 15000;
const PERMISSION_RECHECK_TIMEOUT_MS = 2000;

// La cache del sistema evita esperar un fix nuevo en fichajes seguidos.
const CACHED_POSITION_MAX_AGE_MS = 60000;
const CACHED_POSITION_REQUIRED_ACCURACY_M = 100;

const requireEnabledLocationServices = enabled => {
    if (enabled === false) throw new Error('GPS_DISABLED');
    if (enabled !== true) throw new Error('LOCATION_UNAVAILABLE');
};

const getTimeoutFallback = async (device_type, log = () => {}) => {
    let timerId;
    try {
        log('fallback: consultando servicios y permiso');
        const timeout = new Promise((_, reject) => {
            timerId = setTimeout(() => {
                log('fallback: timeout');
                reject(new Error('LOCATION_UNAVAILABLE'));
            }, PERMISSION_RECHECK_TIMEOUT_MS);
        });
        // Sin volver a mostrar el diálogo: el usuario pudo cambiar los ajustes durante la espera.
        const [servicesEnabled, permission] = await Promise.race([
            Promise.all([Location.hasServicesEnabledAsync(), Location.getForegroundPermissionsAsync()]),
            timeout,
        ]);
        log('fallback: respuesta', 'servicesEnabled=' + servicesEnabled + ' status=' + permission.status);
        requireEnabledLocationServices(servicesEnabled);
        if (permission.status !== 'granted') throw new Error('PERMISSION_DENIED');
        log('fallback: devolviendo posicion nula');
        return { latitude: null, longitude: null, accuracy: null, device_type };
    } catch (error) {
        log('fallback: error', error?.message ?? String(error));
        throw error;
    } finally {
        clearTimeout(timerId);
    }
};

/**
 * Solicita permiso de ubicación y obtiene las coordenadas actuales.
 * Bloquea si el usuario deniega el permiso o si el GPS del sistema está desactivado.
 * El fichaje puede permitir coordenadas nulas solo al vencer la espera de la posición.
 *
 * @throws {Error} Con mensaje 'PERMISSION_DENIED' si no hay permiso de app.
 * @throws {Error} Con mensaje 'GPS_DISABLED' si el GPS del sistema está apagado.
 * @throws {Error} Con mensaje 'LOCATION_TIMEOUT' si no se obtiene una posición a tiempo.
 * @throws {Error} Con mensaje 'LOCATION_UNAVAILABLE' para cualquier otro fallo de posición.
 */
export const getCurrentLocation = async ({ allowTimeoutWithoutPosition = false } = {}) => {
    const startedAt = Date.now();
    const log = (stage, details = '') => {
        console.log('[ubicacion] +' + (Date.now() - startedAt) + 'ms ' + stage + (details ? ' ' + details : ''));
    };

    log('inicio', 'platform=' + Platform.OS + ' allowTimeoutWithoutPosition=' + allowTimeoutWithoutPosition);

    // 1. Comprobar si los servicios de ubicación del sistema están activados
    log('servicios: consultando');
    let servicesEnabled;
    try {
        servicesEnabled = await Location.hasServicesEnabledAsync();
    } catch (error) {
        log('servicios: error', error?.message ?? String(error));
        throw error;
    }
    log('servicios: resultado', 'enabled=' + servicesEnabled);
    requireEnabledLocationServices(servicesEnabled);

    // 2. Permiso de la app: consultar el estado actual y solo pedir si falta.
    // En Android 17, requestPermissions con FINE+COARSE ya concedidos puede no volver
    // hasta cambiar de ciclo de vida; evitar esa llamada cuando el permiso ya esta concedido.
    log('permiso: consultando estado actual');
    let permission;
    try {
        permission = await Location.getForegroundPermissionsAsync();
    } catch (error) {
        log('permiso: error consultando', error?.message ?? String(error));
        throw error;
    }
    log('permiso: estado actual', 'status=' + permission.status + ' accuracy=' + (permission.android?.accuracy ?? 'n/a'));

    if (permission.status !== 'granted') {
        log('permiso: solicitando');
        try {
            permission = await Location.requestForegroundPermissionsAsync();
        } catch (error) {
            log('permiso: error', error?.message ?? String(error));
            throw error;
        }
        log('permiso: respuesta', 'status=' + permission.status + ' accuracy=' + (permission.android?.accuracy ?? 'n/a'));
    } else {
        log('permiso: ya concedido, no se solicita');
    }

    if (permission.status !== 'granted') {
        throw new Error('PERMISSION_DENIED');
    }

    // 3. Limitar la espera JS; Expo no expone cancelación para esta petición nativa.
    const device_type = Platform.OS === 'web' ? 'web' : 'mobile';
    const deadline = new Error('LOCATION_TIMEOUT');
    let timeoutId;
    try {
        const timeout = new Promise((_, reject) => {
            timeoutId = setTimeout(() => {
                log('posicion: timeout JS');
                reject(deadline);
            }, POSITION_TIMEOUT_MS);
        });
        // Reusar una posición reciente y precisa de la cache del sistema.
        if (typeof Location.getLastKnownPositionAsync === 'function') {
            log('cache: consultando', 'maxAge=' + CACHED_POSITION_MAX_AGE_MS + 'ms accuracy<=' + CACHED_POSITION_REQUIRED_ACCURACY_M + 'm');
            const cacheStartedAt = Date.now();
            try {
                const cached = await Promise.race([
                    Promise.resolve(Location.getLastKnownPositionAsync({
                        maxAge: CACHED_POSITION_MAX_AGE_MS,
                        requiredAccuracy: CACHED_POSITION_REQUIRED_ACCURACY_M,
                    })).then(result => {
                        log('cache: respuesta', 'en ' + (Date.now() - cacheStartedAt) + 'ms accuracy=' + (result?.coords?.accuracy ?? 'n/a'));
                        return result;
                    }),
                    timeout,
                ]);
                const cachedCoords = cached?.coords;
                if (cachedCoords && Number.isFinite(cachedCoords.latitude) && Number.isFinite(cachedCoords.longitude)) {
                    log('posicion: recibida de cache', 'accuracy=' + cachedCoords.accuracy);
                    return {
                        latitude: cachedCoords.latitude,
                        longitude: cachedCoords.longitude,
                        accuracy: cachedCoords.accuracy,
                        device_type,
                    };
                }
            } catch (cacheError) {
                if (cacheError === deadline) throw cacheError;
                log('cache: fallida', cacheError?.message ?? String(cacheError));
            }
        }

        log('posicion: solicitando', 'timeout=' + POSITION_TIMEOUT_MS + 'ms accuracy=Balanced');
        const nativeRequestStartedAt = Date.now();
        const position = await Promise.race([
            Promise.resolve(Location.getCurrentPositionAsync({
                accuracy: Location.Accuracy.Balanced,
                mayShowUserSettingsDialog: false,
            })).then(
                result => {
                    log('posicion: tarea nativa resuelta', 'en ' + (Date.now() - nativeRequestStartedAt) + 'ms');
                    return result;
                },
                error => {
                    log('posicion: tarea nativa rechazada', (Date.now() - nativeRequestStartedAt) + 'ms ' + (error?.message ?? String(error)));
                    throw error;
                }
            ),
            timeout,
        ]);

        const { latitude, longitude, accuracy } = position.coords;
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
            log('posicion: invalida', 'accuracy=' + accuracy);
            throw new Error('LOCATION_UNAVAILABLE');
        }

        log('posicion: recibida', 'accuracy=' + accuracy);
        return {
            latitude,
            longitude,
            accuracy,
            device_type,
        };
    } catch (err) {
        // Un error del proveedor nunca equivale al vencimiento del plazo local.
        if (err === deadline) {
            if (allowTimeoutWithoutPosition) {
                log('posicion: vencida, usando fallback');
                return getTimeoutFallback(device_type, log);
            }
            throw err;
        }
        log('posicion: error', err?.message ?? String(err));
        throw new Error('LOCATION_UNAVAILABLE');
    } finally {
        clearTimeout(timeoutId);
    }
};

/**
 * Genera el mensaje de error adecuado según el tipo de error y la plataforma.
 */
export const getLocationErrorMessage = (errorCode) => {
    if (errorCode === 'GPS_DISABLED') {
        if (Platform.OS === 'android') {
            return 'El GPS de tu dispositivo está desactivado.\n\nVe a Ajustes > Ubicación y actívalo para poder fichar.';
        }
        if (Platform.OS === 'ios') {
            return 'Los servicios de localización están desactivados.\n\nVe a Ajustes > Privacidad y seguridad > Localización y actívalos.';
        }
        return 'La ubicación del dispositivo está desactivada. Actívala para poder fichar.';
    }

    if (errorCode === 'PERMISSION_DENIED') {
        if (Platform.OS === 'ios') {
            return 'La app no tiene permiso para acceder a tu ubicación.\n\nVe a: Ajustes > Privacidad y seguridad > Localización > [esta app] y selecciona "Al usar la app".';
        }
        if (Platform.OS === 'android') {
            return 'La app no tiene permiso para acceder a tu ubicación.\n\nVe a: Ajustes > Aplicaciones > [esta app] > Permisos > Ubicación y actívala.';
        }
        return 'Permiso de ubicación denegado. Haz clic en el candado (🔒) de la barra de direcciones y activa "Ubicación".';
    }

    if (errorCode === 'LOCATION_TIMEOUT') {
        return 'La ubicación tardó demasiado. Comprueba que tienes señal e inténtalo de nuevo.';
    }

    // LOCATION_UNAVAILABLE u otros
    return 'No se pudo obtener tu ubicación. Asegúrate de tener el GPS activado y señal, e inténtalo de nuevo.';
};

// Alias para compatibilidad con código anterior
export const getLocationDeniedMessage = () => getLocationErrorMessage('PERMISSION_DENIED');
