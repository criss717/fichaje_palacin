import * as Location from 'expo-location';
import { Platform } from 'react-native';

const POSITION_TIMEOUT_MS = 15000;
const PERMISSION_RECHECK_TIMEOUT_MS = 2000;

const requireEnabledLocationServices = enabled => {
    if (enabled === false) throw new Error('GPS_DISABLED');
    if (enabled !== true) throw new Error('LOCATION_UNAVAILABLE');
};

const getTimeoutFallback = async device_type => {
    let timerId;
    try {
        const timeout = new Promise((_, reject) => {
            timerId = setTimeout(() => reject(new Error('LOCATION_UNAVAILABLE')), PERMISSION_RECHECK_TIMEOUT_MS);
        });
        // Sin volver a mostrar el diálogo: el usuario pudo cambiar los ajustes durante la espera.
        const [servicesEnabled, permission] = await Promise.race([
            Promise.all([Location.hasServicesEnabledAsync(), Location.getForegroundPermissionsAsync()]),
            timeout,
        ]);
        requireEnabledLocationServices(servicesEnabled);
        if (permission.status !== 'granted') throw new Error('PERMISSION_DENIED');
        return { latitude: null, longitude: null, accuracy: null, device_type };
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
    // 1. Comprobar si los servicios de ubicación del sistema están activados
    requireEnabledLocationServices(await Location.hasServicesEnabledAsync());

    // 2. Solicitar permiso de la app
    const { status } = await Location.requestForegroundPermissionsAsync();
    if (status !== 'granted') {
        throw new Error('PERMISSION_DENIED');
    }

    // 3. Limitar la espera JS; Expo no expone cancelación para esta petición nativa.
    const device_type = Platform.OS === 'web' ? 'web' : 'mobile';
    const deadline = new Error('LOCATION_TIMEOUT');
    let timeoutId;
    try {
        const timeout = new Promise((_, reject) => {
            timeoutId = setTimeout(() => reject(deadline), POSITION_TIMEOUT_MS);
        });
        const position = await Promise.race([
            Location.getCurrentPositionAsync({
                accuracy: Location.Accuracy.Balanced,
                mayShowUserSettingsDialog: false,
            }),
            timeout,
        ]);

        const { latitude, longitude, accuracy } = position.coords;
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
            throw new Error('LOCATION_UNAVAILABLE');
        }

        return {
            latitude,
            longitude,
            accuracy,
            device_type,
        };
    } catch (err) {
        // Un error del proveedor nunca equivale al vencimiento del plazo local.
        if (err === deadline) {
            if (allowTimeoutWithoutPosition) return getTimeoutFallback(device_type);
            throw err;
        }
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
