/**
 * @file ws-client.js
 * Cliente WebSocket Seguro (WSS) con reconexión exponencial acotada y filtrado estricto.
 *
 * REGLAS DE CONTRATO Y SEGURIDAD:
 * - Solo WSS (o WS únicamente en localhost para desarrollo local).
 * - Filtra estrictamente por `id_vehiculo === VEHICLE_ID` y tipos de evento conocidos.
 * - NUNCA almacena ni reproduce comandos pendientes tras reconectar.
 * - Notifica `open`, `message`, `error` y `close` para que el controlador desarme ante fallos.
 */

import {
  ENDPOINTS,
  KNOWN_WS_EVENTS,
  SAFETY_DEFAULTS,
  isValidSecureWsUrl,
} from "./config.js";

export class WsClient {
  constructor({
    runtimeConfig,
    getAuthToken,
    onStatusChange,
    onEvent,
    onError,
    onLog,
  }) {
    this.getAuthToken = getAuthToken || (() => "");
    this.onStatusChange = onStatusChange || (() => {});
    this.onEvent = onEvent || (() => {});
    this.onError = onError || (() => {});
    this.onLog = onLog || (() => {});

    this.socket = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.manualClose = false;
    this.useFallbackPath = false;
    this.hasConnectedOnce = false;
    this.status = "disconnected";

    this.updateRuntimeConfig(runtimeConfig);
  }

  updateRuntimeConfig(runtimeConfig) {
    const wsBase = String(runtimeConfig?.WS_BASE_URL || "").trim().replace(/\/+$/, "");
    if (!isValidSecureWsUrl(wsBase)) {
      throw new Error("WS_BASE_URL inválida: se requiere WSS (o WS solo en localhost).");
    }
    this.wsBaseUrl = wsBase;
    this.vehicleId = Number(runtimeConfig?.VEHICLE_ID) || 1;
  }

  buildUrl() {
    const path = this.useFallbackPath
      ? ENDPOINTS.WS_FALLBACK
      : ENDPOINTS.WS_VEHICULO(this.vehicleId);
    const token = String(this.getAuthToken() || "").trim();
    if (token) {
      return `${this.wsBaseUrl}${path}?token=${encodeURIComponent(token)}`;
    }
    return `${this.wsBaseUrl}${path}`;
  }

  getDisplayUrl() {
    // Nunca exponer el token en la interfaz o en la consola
    const path = this.useFallbackPath
      ? ENDPOINTS.WS_FALLBACK
      : ENDPOINTS.WS_VEHICULO(this.vehicleId);
    return `${this.wsBaseUrl}${path}`;
  }

  setStatus(nextStatus, detail = "") {
    this.status = nextStatus;
    this.onStatusChange({ status: nextStatus, detail, url: this.getDisplayUrl() });
  }

  connect() {
    this.manualClose = false;
    this.clearReconnectTimer();

    if (
      this.socket &&
      (this.socket.readyState === WebSocket.OPEN ||
        this.socket.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    const targetUrl = this.buildUrl();
    this.setStatus(this.hasConnectedOnce ? "reconnecting" : "connecting", this.getDisplayUrl());

    try {
      this.socket = new WebSocket(targetUrl);
    } catch (err) {
      this.setStatus("disconnected", err?.message || "No se pudo instanciar WebSocket");
      this.onError("Error al inicializar WebSocket");
      this.scheduleReconnect();
      return;
    }

    this.socket.addEventListener("open", () => {
      this.hasConnectedOnce = true;
      this.reconnectAttempts = 0;
      this.setStatus("online", this.getDisplayUrl());
      this.onLog(
        "success",
        `Sesión WSS abierta en ${this.getDisplayUrl()} (sin reproducción de comandos previos).`
      );
    });

    this.socket.addEventListener("message", (event) => {
      this.handleRawMessage(event.data);
    });

    this.socket.addEventListener("error", () => {
      this.onLog("error", `Error de transporte en canal WSS (${this.getDisplayUrl()}).`);
      this.onError("Error de canal WebSocket");
    });

    this.socket.addEventListener("close", (closeEvent) => {
      this.socket = null;
      if (this.manualClose) {
        this.setStatus("disconnected", "Desconectado manualmente");
        return;
      }

      const codeInfo = closeEvent?.code ? `código ${closeEvent.code}` : "cierre inesperado";
      this.onLog("warn", `Canal WSS cerrado (${codeInfo}).`);
      this.onError(`Desconexión WSS (${codeInfo})`);

      // Probar ruta fallback /ws una vez si nunca conectó en /ws/{id}
      if (!this.hasConnectedOnce && !this.useFallbackPath) {
        this.useFallbackPath = true;
        this.scheduleReconnect(800);
        return;
      }

      this.scheduleReconnect();
    });
  }

  handleRawMessage(rawData) {
    let payload;
    try {
      payload = JSON.parse(String(rawData));
    } catch {
      this.onLog("warn", "Mensaje WSS descartado: JSON malformado.");
      return;
    }

    if (!payload || typeof payload !== "object") return;

    // 1. Filtrado estricto por vehículo
    const receivedVehicleId = Number(
      payload.id_vehiculo ?? payload.estado?.id_vehiculo ?? NaN
    );
    if (Number.isFinite(receivedVehicleId) && receivedVehicleId !== this.vehicleId) {
      return;
    }

    // 2. Filtrado por tipo de evento conocido del contrato
    const evento = String(payload.evento || "").trim().toUpperCase();
    if (!evento || !KNOWN_WS_EVENTS.includes(evento)) {
      this.onLog("warn", `Evento WSS ignorado por no pertenecer al contrato: "${evento || "(vacío)"}".`);
      return;
    }

    this.onEvent(payload);
  }

  scheduleReconnect(overrideDelayMs = null) {
    this.clearReconnectTimer();
    if (this.manualClose) return;

    if (this.reconnectAttempts >= SAFETY_DEFAULTS.WS_MAX_RECONNECT_ATTEMPTS) {
      this.setStatus(
        "disconnected",
        `Límite de reconexión alcanzado (${SAFETY_DEFAULTS.WS_MAX_RECONNECT_ATTEMPTS} intentos)`
      );
      this.onLog(
        "error",
        `Reconexión WSS detenida tras ${SAFETY_DEFAULTS.WS_MAX_RECONNECT_ATTEMPTS} intentos. Usa "Reconectar" cuando el servidor esté activo.`
      );
      return;
    }

    const expDelay = Math.min(
      SAFETY_DEFAULTS.WS_MAX_RECONNECT_MS,
      SAFETY_DEFAULTS.WS_INITIAL_RECONNECT_MS * Math.pow(2, this.reconnectAttempts)
    );
    const delayMs = overrideDelayMs ?? expDelay;
    this.reconnectAttempts += 1;

    this.setStatus(
      "reconnecting",
      `Reintento ${this.reconnectAttempts}/${SAFETY_DEFAULTS.WS_MAX_RECONNECT_ATTEMPTS} en ${(delayMs / 1000).toFixed(1)} s`
    );

    this.reconnectTimer = window.setTimeout(() => {
      this.connect();
    }, delayMs);
  }

  resetAndReconnect() {
    this.disconnect();
    this.reconnectAttempts = 0;
    this.useFallbackPath = false;
    this.hasConnectedOnce = false;
    this.connect();
  }

  clearReconnectTimer() {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  disconnect() {
    this.manualClose = true;
    this.clearReconnectTimer();
    if (this.socket) {
      try {
        this.socket.close(1000, "Cierre limpio cliente CV");
      } catch {
        // socket ya cerrado
      }
      this.socket = null;
    }
    this.setStatus("disconnected", "Desconectado");
  }
}
