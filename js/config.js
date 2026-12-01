/**
 * @file config.js
 * Configuración centralizada y contratos reales del backend FastAPI / AWS EC2 / RDS / WSS.
 *
 * REGLAS DE SEGURIDAD:
 * - Cero secretos, cero contraseñas, cero tokens privilegiados y cero claves AWS/RDS.
 * - Solo HTTPS y WSS en producción (localhost/127.0.0.1 permitido únicamente para pruebas locales).
 * - Versiones fijadas y compatibles de MediaPipe Tasks Vision, WASM y modelo Hand Landmarker.
 */

const RUNTIME_STORAGE_KEY = "cv_lab_runtime_endpoints_v1";

/**
 * Contratos reales verificados en app/main.py, app/services/vehiculo_service.py,
 * app/routers/auth.py y app/models/schemas.py del backend vehiculo_iot_api.
 */
export const DEFAULT_RUNTIME = Object.freeze({
  API_BASE_URL: "https://52.4.170.82:8000",
  WS_BASE_URL: "wss://52.4.170.82:8000",
  VEHICLE_ID: 1,
});

/**
 * Versiones fijadas y verificadas (HTTP 200) de MediaPipe Tasks Vision.
 * Mantener sincronizados el bundle JS y la carpeta WASM en exactamente la misma versión.
 */
export const MEDIAPIPE_CONFIG = Object.freeze({
  VERSION: "0.10.14",
  VISION_BUNDLE_URL:
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs",
  WASM_BASE_URL:
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm",
  HAND_LANDMARKER_MODEL_URL:
    "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
  NUM_HANDS: 2,
  MIN_HAND_DETECTION_CONFIDENCE: 0.65,
  MIN_HAND_PRESENCE_CONFIDENCE: 0.65,
  MIN_TRACKING_CONFIDENCE: 0.6,
});

/**
 * Rutas REST y WebSocket reales del backend vehiculo_iot_api.
 * GET: solo consultas. Escritura: POST /api/control/movimiento (alias /api/movimientos).
 */
export const ENDPOINTS = Object.freeze({
  ROOT_HEALTH: "/",
  RDS_HEALTH: "/api/health/db",
  SWAGGER_DOCS: "/docs",
  OPENAPI_JSON: "/openapi.json",
  VEHICULOS: "/api/vehiculos",
  COMANDOS_VEHICULO: (id) => `/api/vehiculos/${encodeURIComponent(id)}/comandos`,
  COMANDOS_QUERY: (id) => `/api/comandos?id_vehiculo=${encodeURIComponent(id)}`,
  ESTADO_VEHICULO: (id) => `/api/vehiculos/${encodeURIComponent(id)}/estado`,
  CONTROL_MOVIMIENTO: "/api/control/movimiento",
  MOVIMIENTOS_ALIAS: "/api/movimientos",
  AUTH_LOGIN: "/api/auth/login",
  AUTH_LOGOUT: "/api/auth/logout",
  AUTH_ME: "/api/auth/me",
  INVITADO_PRUEBA: "/api/invitado/solicitar-prueba",
  WS_VEHICULO: (id) => `/ws/${encodeURIComponent(id)}`,
  WS_FALLBACK: "/ws",
});

/**
 * Catálogo oficial de 12 movimientos + 13 DETENER (verificado en vehiculo_service.py).
 * Se valida y sincroniza contra GET /api/vehiculos/{id}/comandos cuando la API está en línea.
 */
export const OFFICIAL_CATALOG = Object.freeze([
  Object.freeze({ id_comando: 1,  codigo: 1,  nombre: "ADELANTE",          etiqueta: "01 · ADELANTE",          categoria: "DIRECCION", mano: "IZQUIERDA", discreto: false }),
  Object.freeze({ id_comando: 2,  codigo: 2,  nombre: "ATRAS",             etiqueta: "02 · ATRÁS",             categoria: "DIRECCION", mano: "IZQUIERDA", discreto: false }),
  Object.freeze({ id_comando: 3,  codigo: 3,  nombre: "GIRAR_IZQUIERDA",   etiqueta: "03 · GIRAR IZQUIERDA",   categoria: "DIRECCION", mano: "IZQUIERDA", discreto: false }),
  Object.freeze({ id_comando: 4,  codigo: 4,  nombre: "GIRAR_DERECHA",     etiqueta: "04 · GIRAR DERECHA",     categoria: "DIRECCION", mano: "IZQUIERDA", discreto: false }),
  Object.freeze({ id_comando: 5,  codigo: 5,  nombre: "MOVER_IZQUIERDA",   etiqueta: "05 · MOVER IZQUIERDA",   categoria: "MECANISMO", mano: "DERECHA",   discreto: false }),
  Object.freeze({ id_comando: 6,  codigo: 6,  nombre: "MOVER_DERECHA",     etiqueta: "06 · MOVER DERECHA",     categoria: "MECANISMO", mano: "DERECHA",   discreto: false }),
  Object.freeze({ id_comando: 7,  codigo: 7,  nombre: "SUBIR_BRAZO",       etiqueta: "07 · SUBIR BRAZO",       categoria: "MECANISMO", mano: "DERECHA",   discreto: false }),
  Object.freeze({ id_comando: 8,  codigo: 8,  nombre: "BAJAR_BRAZO",       etiqueta: "08 · BAJAR BRAZO",       categoria: "MECANISMO", mano: "DERECHA",   discreto: false }),
  Object.freeze({ id_comando: 9,  codigo: 9,  nombre: "LUZ_LED",           etiqueta: "09 · LUZ / LED",         categoria: "AUXILIAR",  mano: "DERECHA",   discreto: true  }),
  Object.freeze({ id_comando: 10, codigo: 10, nombre: "ACTIVAR_SONIDO",    etiqueta: "10 · ACTIVAR SONIDO",    categoria: "AUXILIAR",  mano: "DERECHA",   discreto: true  }),
  Object.freeze({ id_comando: 11, codigo: 11, nombre: "DESACTIVAR_SONIDO", etiqueta: "11 · DESACTIVAR SONIDO", categoria: "AUXILIAR",  mano: "DERECHA",   discreto: true  }),
  Object.freeze({ id_comando: 12, codigo: 12, nombre: "CONTROL_REMOTO",    etiqueta: "12 · VELOCIDAD",         categoria: "AUXILIAR",  mano: "DERECHA",   discreto: true  }),
  Object.freeze({ id_comando: 13, codigo: 13, nombre: "DETENER",           etiqueta: "13 · DETENER (STOP)",    categoria: "SEGURIDAD", mano: "AMBAS",     discreto: false }),
]);

/**
 * Eventos WSS conocidos del backend FastAPI (vehiculo_service.py / main.py).
 */
export const KNOWN_WS_EVENTS = Object.freeze([
  "CONEXION_ESTABLECIDA",
  "MOVIMIENTO_INDIVIDUAL",
  "ESTADO_ACTUALIZADO",
  "DEMO_INICIADA",
  "DEMO_PASO",
  "DEMO_PAUSA",
  "DEMO_FINALIZADA",
  "CLAXON",
  "VOLUMEN_ACTUALIZADO",
  "VELOCIDAD_ACTUALIZADA",
  "PING",
  "ERROR_RBAC",
]);

/**
 * Parámetros predeterminados de seguridad, red, CV y umbrales geométricos ajustables.
 * Nota: `origen` en EjecutarMovimientoRequest tiene max_length = 30 en schemas.py.
 */
export const SAFETY_DEFAULTS = Object.freeze({
  ORIGIN_TAG: "CV-LAB",
  ORIGIN_STOP_TAG: "PRIORIDAD-DETENER",
  STABLE_CONFIRM_MS: 450,
  STOP_CONFIRM_MS: 150,
  LATCH_MODE_DEFAULT: true,
  MAX_PALM_VELOCITY_PER_SEC: 0.75,
  TRACKING_LOSS_STOP_MS: 200,
  DISCRETE_COOLDOWN_MS: 900,
  FETCH_TIMEOUT_MS: 8000,
  HEALTH_POLL_INTERVAL_MS: 12000,
  WS_INITIAL_RECONNECT_MS: 1500,
  WS_MAX_RECONNECT_MS: 20000,
  WS_MAX_RECONNECT_ATTEMPTS: 6,
  MAX_CONSOLE_LOGS: 120,
  MAX_INFERENCE_FPS: 24,
});

export const GESTURE_DEFAULTS = Object.freeze({
  mirroredInput: true,
  // Filtro anti-movimientos ajenos: ignora manos muy lejanas o cortadas en el borde
  minPalmSize: 0.105,
  edgeMargin: 0.045,
  // Umbrales angulares más firmes (grados) respecto al ángulo calibrado de la palma izquierda (0 -> 9)
  tiltEnterDeg: 25,
  tiltExitDeg: 17,
  // Zona muerta vertical más amplia (coordenadas normalizadas 0..1) respecto al centro calibrado (landmark 9)
  verticalEnterNorm: 0.12,
  verticalExitNorm: 0.075,
  // Escala relativa de palma para empuje frontal (evita falsos disparos al inclinarse levemente)
  forwardScaleEnter: 1.42,
  // Umbral normalizado pulgar (4) <-> índice (8) dividido entre tamaño de palma dist(0, 9)
  pinchEnterRatio: 0.38,
  pinchExitRatio: 0.48,
  // Ángulos articulares (grados) en PIP/DIP para decidir extensión vs flexión de dedos
  fingerExtendedAngleDeg: 148,
  fingerCurledAngleDeg: 125,
  thumbExtendedAngleDeg: 145,
});

/**
 * Valida que una URL sea estrictamente HTTPS (o HTTP solo en localhost/127.0.0.1).
 */
export function isValidSecureHttpUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Valida que una URL WebSocket sea estrictamente WSS (o WS solo en localhost/127.0.0.1).
 */
export function isValidSecureWsUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    if (u.protocol === "wss:") return true;
    if (u.protocol === "ws:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Deriva la URL WSS base correspondiente a una URL HTTPS base.
 */
export function deriveWsBaseFromHttp(apiBaseUrl) {
  const u = new URL(apiBaseUrl);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  return u.origin;
}

/**
 * Carga la configuración de runtime (sin secretos) desde sessionStorage o valores predeterminados.
 */
export function loadRuntimeConfig() {
  try {
    const raw = window.sessionStorage?.getItem(RUNTIME_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_RUNTIME };
    const parsed = JSON.parse(raw);
    const apiBase = isValidSecureHttpUrl(parsed.API_BASE_URL)
      ? parsed.API_BASE_URL.replace(/\/+$/, "")
      : DEFAULT_RUNTIME.API_BASE_URL;
    const wsBase = isValidSecureWsUrl(parsed.WS_BASE_URL)
      ? parsed.WS_BASE_URL.replace(/\/+$/, "")
      : deriveWsBaseFromHttp(apiBase);
    const vehicleId =
      Number.isInteger(Number(parsed.VEHICLE_ID)) && Number(parsed.VEHICLE_ID) > 0
        ? Number(parsed.VEHICLE_ID)
        : DEFAULT_RUNTIME.VEHICLE_ID;

    return {
      API_BASE_URL: apiBase,
      WS_BASE_URL: wsBase,
      VEHICLE_ID: vehicleId,
    };
  } catch {
    return { ...DEFAULT_RUNTIME };
  }
}

/**
 * Persiste configuración de endpoints (solo HTTPS/WSS y vehicleId, nunca credenciales) en sessionStorage.
 */
export function saveRuntimeConfig({ apiBaseUrl, wsBaseUrl, vehicleId }) {
  const cleanApi = String(apiBaseUrl || "").trim().replace(/\/+$/, "");
  if (!isValidSecureHttpUrl(cleanApi)) {
    throw new Error("La URL de API debe usar HTTPS (solo se permite HTTP en localhost).");
  }
  const rawWs = String(wsBaseUrl || deriveWsBaseFromHttp(cleanApi)).trim().replace(/\/+$/, "");
  if (!isValidSecureWsUrl(rawWs)) {
    throw new Error("La URL de WebSocket debe usar WSS (solo se permite WS en localhost).");
  }
  const cleanWs = new URL(rawWs).origin;
  const cleanVehicleId = Number(vehicleId);
  if (!Number.isInteger(cleanVehicleId) || cleanVehicleId <= 0) {
    throw new Error("El ID de vehículo debe ser un entero positivo.");
  }
  const next = {
    API_BASE_URL: cleanApi,
    WS_BASE_URL: cleanWs,
    VEHICLE_ID: cleanVehicleId,
  };
  try {
    window.sessionStorage?.setItem(RUNTIME_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // sessionStorage puede no estar disponible en contextos restringidos
  }
  return next;
}
