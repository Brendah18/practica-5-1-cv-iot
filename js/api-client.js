/**
 * @file api-client.js
 * Adaptador REST centralizado (Fetch + async/await + timeout + validación de JSON/catálogo).
 *
 * REGLAS DE CONTRATO Y SEGURIDAD:
 * - GET se usa exclusivamente para consultas (salud, RDS, catálogo, estado).
 * - Escritura únicamente según contrato real: POST /api/control/movimiento (alias /api/movimientos).
 * - Autenticación Bearer real desde sessionStorage (CERO contraseñas o tokens fijos en código).
 * - Nunca oculta errores ni simula éxito; si el diagnóstico RDS no responde devuelve "unverified" (Sin verificar).
 */

import {
  ENDPOINTS,
  OFFICIAL_CATALOG,
  SAFETY_DEFAULTS,
  isValidSecureHttpUrl,
} from "./config.js";

const AUTH_TOKEN_KEY = "cv_lab_auth_token_v1";
const AUTH_USER_KEY = "cv_lab_auth_user_v1";

export class ApiClient {
  constructor(runtimeConfig) {
    this.updateRuntimeConfig(runtimeConfig);
    this.validatedCatalog = new Map();
    for (const item of OFFICIAL_CATALOG) {
      this.validatedCatalog.set(item.nombre, { ...item });
    }
  }

  updateRuntimeConfig(runtimeConfig) {
    const base = String(runtimeConfig?.API_BASE_URL || "").trim().replace(/\/+$/, "");
    if (!isValidSecureHttpUrl(base)) {
      throw new Error("API_BASE_URL inválida: se requiere HTTPS (o HTTP solo en localhost).");
    }
    this.baseUrl = base;
    this.vehicleId = Number(runtimeConfig?.VEHICLE_ID) || 1;
  }

  getAuthToken() {
    try {
      return window.sessionStorage?.getItem(AUTH_TOKEN_KEY) || "";
    } catch {
      return "";
    }
  }

  getAuthUser() {
    try {
      const raw = window.sessionStorage?.getItem(AUTH_USER_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  setSession(token, userObj) {
    try {
      if (token) window.sessionStorage?.setItem(AUTH_TOKEN_KEY, String(token));
      if (userObj) window.sessionStorage?.setItem(AUTH_USER_KEY, JSON.stringify(userObj));
    } catch {
      // sessionStorage no disponible
    }
  }

  clearSession() {
    try {
      window.sessionStorage?.removeItem(AUTH_TOKEN_KEY);
      window.sessionStorage?.removeItem(AUTH_USER_KEY);
    } catch {
      // noop
    }
  }

  /**
   * Cliente Fetch genérico con AbortController, validación JSON y propagación honesta de errores.
   */
  async request(path, options = {}, timeoutMs = SAFETY_DEFAULTS.FETCH_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);

    const token = this.getAuthToken();
    const url = `${this.baseUrl}${path}`;
    const headers = {
      Accept: "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    };

    try {
      const response = await fetch(url, {
        ...options,
        headers,
        mode: "cors",
        signal: controller.signal,
      });

      const contentType = response.headers.get("content-type") || "";
      let data = null;
      if (contentType.includes("application/json")) {
        try {
          data = await response.json();
        } catch {
          throw new Error(`Respuesta JSON malformada desde ${path} (HTTP ${response.status}).`);
        }
      } else {
        data = await response.text();
      }

      if (!response.ok) {
        const detail =
          data && typeof data === "object" && data.detail
            ? String(data.detail)
            : `HTTP ${response.status} en ${path}`;
        const err = new Error(detail);
        err.status = response.status;
        err.data = data;
        throw err;
      }

      return { ok: true, status: response.status, data };
    } catch (err) {
      if (err?.name === "AbortError") {
        const timeoutErr = new Error(`Tiempo de espera agotado (${timeoutMs} ms) al consultar ${path}.`);
        timeoutErr.isTimeout = true;
        throw timeoutErr;
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  }

  /**
   * Consulta GET de salud de API (/) y diagnóstico real de RDS (/api/health/db).
   * Si el endpoint de diagnóstico RDS no responde o no existe -> "unverified" ("Sin verificar").
   */
  async checkHealth() {
    let apiStatus = "offline"; // "online" | "offline"
    let rdsStatus = "unverified"; // "online" | "offline" | "unverified"
    let errorDetail = null;

    try {
      const rootRes = await this.request(ENDPOINTS.ROOT_HEALTH, { method: "GET" }, 5000);
      if (rootRes.ok && rootRes.data && typeof rootRes.data === "object") {
        apiStatus = "online";
      }
    } catch (err) {
      apiStatus = "offline";
      errorDetail = err?.message || "API inaccesible (verifica servidor o certificado SSL).";
    }

    if (apiStatus === "online") {
      try {
        const dbRes = await this.request(ENDPOINTS.RDS_HEALTH, { method: "GET" }, 5000);
        if (dbRes.ok && dbRes.data && typeof dbRes.data === "object") {
          const isOnline =
            dbRes.data.rds_status === "online" || dbRes.data.status === "online";
          rdsStatus = isOnline ? "online" : "unverified";
        }
      } catch (err) {
        if (err?.status === 503) {
          rdsStatus = "offline";
          errorDetail = err.message;
        } else if (err?.status === 404) {
          rdsStatus = "unverified";
        } else {
          rdsStatus = "unverified";
        }
      }
    }

    return {
      apiStatus,
      rdsStatus,
      errorDetail,
      checkedAt: new Date().toISOString(),
    };
  }

  /**
   * Consulta GET del catálogo real de comandos en RDS y valida estructura JSON.
   */
  async fetchCatalog(vehicleId = this.vehicleId) {
    let res;
    try {
      res = await this.request(ENDPOINTS.COMANDOS_VEHICULO(vehicleId), { method: "GET" });
    } catch (err) {
      if (err?.status === 404) {
        res = await this.request(ENDPOINTS.COMANDOS_QUERY(vehicleId), { method: "GET" });
      } else {
        throw err;
      }
    }

    if (!Array.isArray(res.data) || res.data.length === 0) {
      throw new Error("El catálogo devuelto por el backend está vacío o tiene formato inválido.");
    }

    const sanitized = [];
    const nextMap = new Map();
    for (const row of res.data) {
      if (!row || typeof row !== "object") continue;
      const id = Number(row.id_comando);
      const nombre = String(row.nombre || "").trim().toUpperCase();
      const codigo = Number(row.codigo ?? id);
      if (!Number.isInteger(id) || id <= 0 || !nombre) continue;
      const item = {
        id_comando: id,
        codigo: Number.isFinite(codigo) ? codigo : id,
        nombre,
        descripcion: String(row.descripcion || ""),
        activo: row.activo !== 0,
      };
      sanitized.push(item);
      nextMap.set(nombre, item);
    }

    if (sanitized.length === 0) {
      throw new Error("Ningún comando del catálogo remoto pasó la validación de esquema.");
    }

    this.validatedCatalog = nextMap;
    return sanitized;
  }

  /**
   * Consulta GET del estado actual del vehículo (solo lectura).
   */
  async fetchVehicleState(vehicleId = this.vehicleId) {
    const res = await this.request(ENDPOINTS.ESTADO_VEHICULO(vehicleId), { method: "GET" });
    if (!res.data || typeof res.data !== "object") {
      throw new Error("Respuesta inválida en GET estado del vehículo.");
    }
    return res.data;
  }

  /**
   * Autenticación real contra POST /api/auth/login (sin credenciales embebidas ni respaldos falsos).
   */
  async login(email, password) {
    const cleanEmail = String(email || "").trim().toLowerCase();
    const rawPassword = String(password || "");
    if (!cleanEmail || !rawPassword) {
      throw new Error("Ingresa correo y contraseña válidos.");
    }

    const res = await this.request(ENDPOINTS.AUTH_LOGIN, {
      method: "POST",
      body: JSON.stringify({ email: cleanEmail, password: rawPassword }),
    });

    if (!res.data || typeof res.data !== "object" || !res.data.token) {
      throw new Error("El servidor de autenticación no devolvió un token válido.");
    }

    this.setSession(res.data.token, res.data);
    return res.data;
  }

  /**
   * Solicita sesión temporal de invitado (5 min, solo ADELANTE / ATRAS / DETENER).
   */
  async requestGuestSession(emailInvitado = "invitado@iot.com") {
    const res = await this.request(ENDPOINTS.INVITADO_PRUEBA, {
      method: "POST",
      body: JSON.stringify({
        id_vehiculo: this.vehicleId,
        email_invitado: String(emailInvitado || "invitado@iot.com").trim(),
        duracion_minutos: 5,
      }),
    });

    if (!res.data || !res.data.token_sesion) {
      throw new Error("Respuesta inválida al solicitar sesión temporal de invitado.");
    }

    const guestProfile = {
      id_usuario: 3,
      nombre_completo: "Invitado (Sesión 5 min)",
      email: String(emailInvitado || "invitado@iot.com").trim(),
      rol: "INVITADO",
      vehiculos_asignados: [this.vehicleId],
      comandos_permitidos: res.data.comandos_permitidos || ["ADELANTE", "ATRAS", "DETENER"],
    };
    this.setSession(res.data.token_sesion, guestProfile);
    return { token: res.data.token_sesion, user: guestProfile, raw: res.data };
  }

  async logout() {
    try {
      if (this.getAuthToken()) {
        await this.request(ENDPOINTS.AUTH_LOGOUT, { method: "POST" }, 3500);
      }
    } finally {
      this.clearSession();
    }
  }

  /**
   * Envía un movimiento validado contra el catálogo real usando el contrato exacto:
   * POST /api/control/movimiento  (fallback POST /api/movimientos ante 404/405).
   * Body exacto (EjecutarMovimientoRequest): { id_vehiculo, id_comando, origen (<= 30 chars) }.
   */
  async sendMovement({ id_comando, nombre, origen = SAFETY_DEFAULTS.ORIGIN_TAG }) {
    const idCmd = Number(id_comando);
    const cleanName = String(nombre || "").trim().toUpperCase();
    const cleanOrigin = String(origen || SAFETY_DEFAULTS.ORIGIN_TAG).trim().slice(0, 30);

    if (!Number.isInteger(idCmd) || idCmd <= 0) {
      throw new Error("Rechazo local: id_comando inválido.");
    }
    if (cleanName && this.validatedCatalog.size > 0 && !this.validatedCatalog.has(cleanName)) {
      throw new Error(`Rechazo local: comando "${cleanName}" no pertenece al catálogo validado.`);
    }

    const payload = {
      id_vehiculo: this.vehicleId,
      id_comando: idCmd,
      origen: cleanOrigin,
    };

    try {
      const res = await this.request(ENDPOINTS.CONTROL_MOVIMIENTO, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      this.validateMovementResponse(res.data);
      return res;
    } catch (err) {
      if (err?.status === 404 || err?.status === 405) {
        const resFallback = await this.request(ENDPOINTS.MOVIMIENTOS_ALIAS, {
          method: "POST",
          body: JSON.stringify(payload),
        });
        this.validateMovementResponse(resFallback.data);
        return resFallback;
      }
      throw err;
    }
  }

  validateMovementResponse(data) {
    if (!data || typeof data !== "object") {
      throw new Error("Respuesta REST de movimiento con estructura inesperada.");
    }
    const idVeh = Number(data.id_vehiculo ?? data.estado?.id_vehiculo);
    if (Number.isFinite(idVeh) && idVeh !== this.vehicleId) {
      throw new Error(`La respuesta corresponde a otro vehículo (#${idVeh}).`);
    }
  }
}
