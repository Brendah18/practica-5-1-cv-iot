/**
 * @file command-controller.js
 * Máquina de estados determinista y árbitro de seguridad para comandos por visión.
 *
 * GARANTÍAS DE CONTROL SEGURO (100 % puro, sin dependencias de DOM):
 * - Inicia DESARMADO y en modo SIMULACIÓN LOCAL (`mode: "LOCAL"`).
 * - Impide habilitar envío real (`mode: "REMOTE"`) si API o WSS no están disponibles.
 * - Confirma gestos estables durante `stableConfirmMs` (250 ms predeterminado, ajustable).
 * - Pérdida de seguimiento o gesto ambiguo/neutro durante `lossTimeoutMs` (200 ms) activa DETENER.
 * - Ambos puños, puño STOP, conflictos y botón DETENER tienen prioridad inmediata (0 ms).
 * - Un solo movimiento activo a la vez; evita envíos repetidos por fotograma.
 * - Ante cierre de cámara, pestaña oculta, error HTTP/WSS o desconexión: desarma, solicita STOP
 *   si hay canal disponible y descarta cualquier estado pendiente (CERO reproducción tras reconectar).
 */

import { OFFICIAL_CATALOG, SAFETY_DEFAULTS } from "./config.js";

export class CommandController {
  /**
   * @param {object} deps
   * @param {function(object): Promise<object>} [deps.sendRemoteCommand] Adaptador REST inyectable
   * @param {function(object): void} [deps.onStateChange] Callback de actualización de estado UI
   * @param {function(string, string, object?): void} [deps.onLog] Callback de bitácora acotada
   * @param {function(): number} [deps.now] Reloj monotónico inyectable para pruebas deterministas
   */
  constructor(deps = {}) {
    this.sendRemoteCommand = deps.sendRemoteCommand || null;
    this.onStateChange = deps.onStateChange || (() => {});
    this.onLog = deps.onLog || (() => {});
    this.now = deps.now || (() => performance.now());

    this.catalogByName = new Map();
    this.setCatalog(OFFICIAL_CATALOG);

    // Estado seguro inicial y máquina de 5 estados explícitos (DESARMADO | LOCAL | ARMADO | ENVIANDO | ERROR)
    this.mode = "LOCAL"; // "LOCAL" | "REMOTE"
    this.armed = false;
    this.errorFlag = false;
    this.lastErrorReason = null;
    this.apiAvailable = false;
    this.wsAvailable = false;

    // Parámetros ajustables de seguridad
    this.stableConfirmMs = SAFETY_DEFAULTS.STABLE_CONFIRM_MS;
    this.lossTimeoutMs = SAFETY_DEFAULTS.TRACKING_LOSS_STOP_MS;
    this.discreteCooldownMs = SAFETY_DEFAULTS.DISCRETE_COOLDOWN_MS;

    // Estado determinista de debounce / watchdog
    this.candidateCommand = null;
    this.candidateSinceMs = null;
    this.lossOrAmbiguousSinceMs = null;

    // Estado de envío, epoch anti-respuestas tardías tras STOP y trazabilidad separada
    this.activeCommand = "DETENER";
    this.lastDispatchedCommand = null;
    this.lastDispatchTimeMs = 0;
    this.requestSequence = 0;
    this.stopEpoch = 0;
    this.inFlight = false;
    this.lastRequested = null;
    this.lastHttpResult = null;
    this.lastWsEvent = null;
  }

  /**
   * API pública limpia para reutilización en CONTROL (Requisito 9.2):
   * iniciar(), detener(motivo) y actualizar(evalResult, timestampMs) sin dependencia de DOM.
   */
  iniciar() {
    return this.setArmed(true);
  }

  detener(motivo = "Detención prioritaria (detener)") {
    return this.requestPriorityStop(motivo);
  }

  actualizar(evalResult, timestampMs = this.now()) {
    return this.processFrame(evalResult, timestampMs);
  }

  /**
   * Calcula de forma determinista el estado principal de la máquina de estados (Requisito 6.1):
   * DESARMADO | LOCAL | ARMADO | ENVIANDO | ERROR.
   */
  computeSystemState() {
    if (this.inFlight && this.mode === "REMOTE") return "ENVIANDO";
    if (this.errorFlag) return "ERROR";
    if (!this.armed) return "DESARMADO";
    return this.mode === "REMOTE" ? "ARMADO" : "LOCAL";
  }

  setCatalog(items) {
    if (!Array.isArray(items) || items.length === 0) return;
    const next = new Map();
    for (const item of items) {
      const key = String(item?.nombre || "").trim().toUpperCase();
      const id = Number(item?.id_comando);
      if (!key || !Number.isInteger(id) || id <= 0) continue;
      const official = OFFICIAL_CATALOG.find((c) => c.nombre === key);
      next.set(key, {
        id_comando: id,
        codigo: Number(item?.codigo ?? id),
        nombre: key,
        etiqueta: item?.etiqueta || official?.etiqueta || `${String(id).padStart(2, "0")} · ${key}`,
        discreto: Boolean(official?.discreto),
      });
    }
    if (next.size > 0) {
      this.catalogByName = next;
    }
  }

  resolveCommandEntry(commandName) {
    const key = String(commandName || "").trim().toUpperCase();
    return this.catalogByName.get(key) || null;
  }

  setTimings({ stableConfirmMs, lossTimeoutMs }) {
    if (Number.isFinite(stableConfirmMs) && stableConfirmMs >= 50 && stableConfirmMs <= 2000) {
      this.stableConfirmMs = Math.round(stableConfirmMs);
    }
    if (Number.isFinite(lossTimeoutMs) && lossTimeoutMs >= 50 && lossTimeoutMs <= 2000) {
      this.lossTimeoutMs = Math.round(lossTimeoutMs);
    }
    this.emitState();
  }

  /**
   * Actualiza la salud de los canales reales. Si se pierde API o WSS estando armado en modo remoto,
   * desarma inmediatamente y solicita DETENER si todavía existe canal disponible.
   */
  setChannelHealth({ apiAvailable, wsAvailable }) {
    const prevApi = this.apiAvailable;
    const prevWs = this.wsAvailable;
    if (typeof apiAvailable === "boolean") this.apiAvailable = apiAvailable;
    if (typeof wsAvailable === "boolean") this.wsAvailable = wsAvailable;

    if (this.mode === "REMOTE" && this.armed && (!this.apiAvailable || !this.wsAvailable)) {
      const lostChannel = !this.apiAvailable ? "API REST" : "WSS";
      this.failSafeDisarm(`Pérdida de canal ${lostChannel}`, {
        tryRemoteStop: this.apiAvailable,
        markError: true,
      });
    } else if (prevApi !== this.apiAvailable || prevWs !== this.wsAvailable) {
      this.emitState();
    }
  }

  canArmRemote() {
    return Boolean(this.apiAvailable && this.wsAvailable && typeof this.sendRemoteCommand === "function");
  }

  setMode(nextMode) {
    const target = nextMode === "REMOTE" ? "REMOTE" : "LOCAL";
    if (target === "REMOTE" && !this.canArmRemote()) {
      this.onLog(
        "warn",
        "Bloqueado envío real: API REST y WSS deben estar en línea antes de activar modo remoto."
      );
      this.emitState();
      return { ok: false, reason: "API y WSS deben estar disponibles para habilitar envío real." };
    }
    // Al cambiar de modo siempre inicia desarmado, limpia error previo y sin comandos pendientes
    this.mode = target;
    this.armed = false;
    this.errorFlag = false;
    this.lastErrorReason = null;
    this.clearPendingGestureTimers();
    this.onLog(
      "info",
      target === "REMOTE"
        ? "Modo cambiado a ENVÍO REAL (desarmado por seguridad; habilita envío explícitamente)."
        : "Modo cambiado a SIMULACIÓN LOCAL (ninguna solicitud sale a red)."
    );
    this.emitState();
    return { ok: true, mode: this.mode };
  }

  setArmed(shouldArm) {
    const target = Boolean(shouldArm);
    if (target && this.mode === "REMOTE" && !this.canArmRemote()) {
      this.armed = false;
      this.onLog(
        "error",
        "No se puede habilitar el envío real mientras la API AWS o WSS estén no disponibles."
      );
      this.emitState();
      return { ok: false, reason: "Canales reales no disponibles." };
    }

    if (!target && this.armed) {
      // Desarmar seguro: limpiar pendientes y solicitar STOP si había movimiento activo
      const hadActiveMovement = this.activeCommand && this.activeCommand !== "DETENER";
      this.armed = false;
      this.clearPendingGestureTimers();
      this.onLog("warn", "Envío deshabilitado manualmente.");
      if (hadActiveMovement) {
        this.requestPriorityStop("Deshabilitación manual de envío");
      } else {
        this.emitState();
      }
      return { ok: true, armed: false };
    }

    this.armed = target;
    if (target) {
      this.errorFlag = false;
      this.lastErrorReason = null;
    }
    this.clearPendingGestureTimers();
    this.onLog(
      target ? "success" : "info",
      target
        ? `Control ${this.mode === "REMOTE" ? "REAL (REST+WSS)" : "LOCAL (Simulación)"} ARMADO.`
        : "Control desarmado."
    );
    this.emitState();
    return { ok: true, armed: this.armed };
  }

  clearPendingGestureTimers() {
    this.candidateCommand = null;
    this.candidateSinceMs = null;
    this.lossOrAmbiguousSinceMs = null;
  }

  /**
   * Procesa el resultado de un fotograma evaluado por GestureEngine.
   * No envía por fotograma; solo despacha en transiciones confirmadas.
   */
  processFrame(evalResult, timestampMs = this.now()) {
    if (!evalResult) return { action: "NONE" };

    // 1. Prioridad inmediata (0 ms): ambos puños, puño STOP o conflicto simultáneo
    if (evalResult.priorityImmediate && evalResult.command === "DETENER") {
      this.clearPendingGestureTimers();
      if (this.activeCommand !== "DETENER" || evalResult.status === "CONFLICT") {
        this.triggerDispatch("DETENER", {
          isPriorityStop: true,
          reason: evalResult.reason || "STOP prioritario inmediato",
          timestampMs,
        });
        return { action: "DISPATCH_PRIORITY_STOP", command: "DETENER" };
      }
      return { action: "HOLD_STOP", command: "DETENER" };
    }

    // 2. Pérdida de seguimiento, gesto ambiguo o zona muerta neutra
    if (
      evalResult.status === "NO_HANDS" ||
      evalResult.status === "AMBIGUOUS" ||
      evalResult.status === "NEUTRAL" ||
      !evalResult.command
    ) {
      this.candidateCommand = null;
      this.candidateSinceMs = null;

      if (this.activeCommand && this.activeCommand !== "DETENER") {
        if (this.lossOrAmbiguousSinceMs === null) {
          this.lossOrAmbiguousSinceMs = timestampMs;
        }
        const elapsed = timestampMs - this.lossOrAmbiguousSinceMs;
        if (elapsed >= this.lossTimeoutMs) {
          this.lossOrAmbiguousSinceMs = null;
          this.triggerDispatch("DETENER", {
            isPriorityStop: true,
            reason: `Auto-STOP tras ${Math.round(elapsed)} ms (${evalResult.status})`,
            timestampMs,
          });
          return { action: "DISPATCH_LOSS_STOP", command: "DETENER" };
        }
        return {
          action: "WAITING_LOSS_TIMEOUT",
          elapsedMs: Math.round(elapsed),
          thresholdMs: this.lossTimeoutMs,
        };
      }

      this.lossOrAmbiguousSinceMs = null;
      return { action: "IDLE" };
    }

    // 3. Gesto activo válido: confirmar estabilidad durante `stableConfirmMs` (250 ms por defecto)
    this.lossOrAmbiguousSinceMs = null;
    const targetCmd = evalResult.command;

    if (this.candidateCommand !== targetCmd) {
      this.candidateCommand = targetCmd;
      this.candidateSinceMs = timestampMs;
      return {
        action: "CONFIRMING",
        candidate: targetCmd,
        elapsedMs: 0,
        thresholdMs: this.stableConfirmMs,
      };
    }

    const stableElapsed = timestampMs - (this.candidateSinceMs ?? timestampMs);
    if (stableElapsed < this.stableConfirmMs) {
      return {
        action: "CONFIRMING",
        candidate: targetCmd,
        elapsedMs: Math.round(stableElapsed),
        thresholdMs: this.stableConfirmMs,
      };
    }

    // Gesto confirmado estable >= stableConfirmMs
    const entry = this.resolveCommandEntry(targetCmd);
    if (!entry) {
      this.onLog("error", `Comando rechazado: "${targetCmd}" no existe en el catálogo oficial.`);
      return { action: "REJECTED_INVALID_CATALOG", command: targetCmd };
    }

    // Evitar ráfagas: si ya es el comando activo actual, no reenviar por fotograma
    if (this.activeCommand === targetCmd) {
      return { action: "HOLD_ACTIVE", command: targetCmd };
    }

    // Cooldown de seguridad para comandos discretos (Luz / Sonido / Velocidad)
    if (
      entry.discreto &&
      this.lastDispatchedCommand === targetCmd &&
      timestampMs - this.lastDispatchTimeMs < this.discreteCooldownMs
    ) {
      return { action: "COOLDOWN", command: targetCmd };
    }

    this.triggerDispatch(targetCmd, {
      isPriorityStop: false,
      reason: `Gesto estable (${Math.round(stableElapsed)} ms): ${evalResult.gestureLabel}`,
      timestampMs,
    });

    return { action: "DISPATCHED", command: targetCmd };
  }

  /**
   * Botón DETENER prioritario (o atajo Espacio/Escape).
   * Siempre tiene prioridad inmediata sin esperar temporizadores e invalida respuestas tardías previas.
   */
  requestPriorityStop(reason = "Botón DETENER prioritario") {
    this.stopEpoch += 1;
    this.clearPendingGestureTimers();
    this.triggerDispatch("DETENER", {
      isPriorityStop: true,
      reason,
      timestampMs: this.now(),
      forceEvenIfDisarmed: this.mode === "REMOTE" && this.apiAvailable,
    });
    return { action: "DISPATCH_PRIORITY_STOP", command: "DETENER" };
  }

  /**
   * Desarme ante fallos (cierre de cámara, pestaña oculta, error HTTP/WSS, desconexión).
   * Solicita STOP si hay canal disponible y nunca encola comandos para reproducir al reconectar.
   */
  failSafeDisarm(reason, { tryRemoteStop = true, markError = false } = {}) {
    const wasArmed = this.armed;
    const hadActiveMovement = this.activeCommand && this.activeCommand !== "DETENER";
    this.stopEpoch += 1;
    this.armed = false;
    if (markError) {
      this.errorFlag = true;
      this.lastErrorReason = reason;
    }
    this.clearPendingGestureTimers();

    this.onLog(
      markError ? "error" : "warn",
      `Desarme seguro activado: ${reason}. No se reproducirán comandos pendientes al reconectar.`
    );

    if ((wasArmed || hadActiveMovement) && tryRemoteStop && this.mode === "REMOTE" && this.apiAvailable) {
      this.triggerDispatch("DETENER", {
        isPriorityStop: true,
        reason: `Fail-safe STOP (${reason})`,
        timestampMs: this.now(),
        forceEvenIfDisarmed: true,
      });
    } else {
      if (this.mode === "REMOTE" && !this.apiAvailable && (wasArmed || hadActiveMovement)) {
        this.onLog(
          "warn",
          "Sin acceso a REST: desarmado localmente (no se afirma STOP remoto sin red)."
        );
      }
      this.activeCommand = "DETENER";
      this.emitState();
    }
  }

  /**
   * Registra un evento WSS recibido desde el servidor (separado del gesto y del HTTP).
   * Nunca atribuye ejecución física al evento.
   */
  recordWsEvent(wsPayload) {
    if (!wsPayload || typeof wsPayload !== "object") return;
    const cmdNombre =
      wsPayload.comando ||
      wsPayload.estado?.comando ||
      wsPayload.accion ||
      wsPayload.evento ||
      "DESCONOCIDO";
    const idCmd = wsPayload.id_comando ?? wsPayload.estado?.id_comando ?? wsPayload.codigo_num ?? null;
    const origen = wsPayload.origen || null;

    const correlated =
      Boolean(this.lastRequested) &&
      String(cmdNombre).toUpperCase() === String(this.lastRequested.nombre).toUpperCase() &&
      (idCmd === null || Number(idCmd) === Number(this.lastRequested.id_comando));

    this.lastWsEvent = {
      evento: String(wsPayload.evento || "EVENTO_WSS"),
      comando: String(cmdNombre),
      id_comando: idCmd,
      origen,
      fecha: wsPayload.estado?.fecha_actualizacion || new Date().toISOString(),
      receivedAt: new Date().toISOString(),
      correlated,
      physicalDisclaimer: "Confirmado por evento WSS (no garantiza ejecución física sin watchdog hardware)",
    };

    this.emitState();
  }

  /**
   * Despacha la transición confirmada hacia simulación local o REST real (sin ráfagas).
   */
  async triggerDispatch(commandName, { isPriorityStop, reason, timestampMs, forceEvenIfDisarmed = false }) {
    const entry = this.resolveCommandEntry(commandName);
    if (!entry) {
      this.onLog("error", `Comando "${commandName}" ausente en catálogo; envío cancelado.`);
      return;
    }

    // Si está desarmado y NO es un STOP forzado de seguridad, solo actualiza el estado local sin enviar a red
    if (!this.armed && !forceEvenIfDisarmed) {
      this.activeCommand = entry.nombre;
      this.lastRequested = {
        seq: ++this.requestSequence,
        id_comando: entry.id_comando,
        codigo: entry.codigo,
        nombre: entry.nombre,
        mode: this.mode,
        armed: false,
        reason: `${reason} (desarmado: sin envío)`,
        at: new Date().toISOString(),
      };
      this.lastHttpResult = {
        status: "Desarmado (Sin envío)",
        ok: true,
        detail: "Desarmado: comando no enviado a la red",
        at: new Date().toISOString(),
      };
      this.onLog("info", `[DESARMADO] ${entry.etiqueta} — ${reason}`);
      this.emitState();
      return;
    }

    this.activeCommand = entry.nombre;
    this.lastDispatchedCommand = entry.nombre;
    this.lastDispatchTimeMs = timestampMs;

    const seq = ++this.requestSequence;
    const origen = isPriorityStop ? SAFETY_DEFAULTS.ORIGIN_STOP_TAG : SAFETY_DEFAULTS.ORIGIN_TAG;

    this.lastRequested = {
      seq,
      id_comando: entry.id_comando,
      codigo: entry.codigo,
      nombre: entry.nombre,
      origen,
      mode: this.mode,
      armed: this.armed,
      reason,
      at: new Date().toISOString(),
    };

    // Modo SIMULACIÓN LOCAL: cero solicitudes HTTP/WSS
    if (this.mode === "LOCAL") {
      this.lastHttpResult = {
        status: "Simulado (Local)",
        ok: true,
        detail: `Simulado localmente (POST no ejecutado) · #${seq}`,
        at: new Date().toISOString(),
      };
      this.onLog(
        isPriorityStop ? "warn" : "info",
        `[LOCAL #${seq}] Solicitado ${entry.etiqueta} (${reason})`
      );
      this.emitState();
      return;
    }

    // Modo REMOTO: verificar disponibilidad real antes de enviar
    if (!this.apiAvailable || (!this.wsAvailable && !isPriorityStop) || !this.sendRemoteCommand) {
      this.lastHttpResult = {
        status: "Bloqueado (Offline)",
        ok: false,
        detail: "Envío bloqueado: API o WSS no disponibles",
        at: new Date().toISOString(),
      };
      this.armed = false;
      this.onLog("error", `[BLOQUEADO #${seq}] ${entry.etiqueta}: canal API/WSS no disponible.`);
      this.emitState();
      return;
    }

    if (isPriorityStop) {
      this.stopEpoch += 1;
    }
    const dispatchEpoch = this.stopEpoch;

    this.inFlight = true;
    this.lastHttpResult = {
      status: "Enviando...",
      ok: null,
      detail: `Enviando POST /api/control/movimiento (#${seq})...`,
      at: new Date().toISOString(),
    };
    this.emitState();

    try {
      const response = await this.sendRemoteCommand({
        id_comando: entry.id_comando,
        codigo: entry.codigo,
        nombre: entry.nombre,
        origen,
      });

      // Requisito 7.5: tras STOP ignorar respuestas tardías de solicitudes anteriores
      if (!isPriorityStop && dispatchEpoch !== this.stopEpoch) {
        this.onLog(
          "warn",
          `[RESPUESTA TARDÍA IGNORADA #${seq}] Respuesta de ${entry.etiqueta} llegó después de STOP; descartada sin reanudar.`
        );
        return;
      }

      this.lastHttpResult = {
        status: `HTTP ${response?.status ?? 200} ACEPTADO`,
        ok: true,
        detail: `Aceptado por FastAPI (#${seq}) · evento ${response?.data?.evento || "MOVIMIENTO_INDIVIDUAL"}`,
        at: new Date().toISOString(),
      };
      this.onLog(
        "success",
        `[HTTP ${response?.status ?? 200} #${seq}] ${entry.etiqueta} aceptado por API (esperando eco WSS).`
      );
    } catch (err) {
      if (!isPriorityStop && dispatchEpoch !== this.stopEpoch) {
        this.onLog("warn", `[ERROR TARDÍO IGNORADO #${seq}] Fallo previo a STOP descartado.`);
        return;
      }
      const msg = err?.message || "Error de comunicación REST";
      this.errorFlag = true;
      this.lastErrorReason = msg;
      this.lastHttpResult = {
        status: `ERROR HTTP${err?.status ? ` ${err.status}` : ""}`,
        ok: false,
        detail: msg,
        at: new Date().toISOString(),
      };
      this.onLog("error", `[HTTP ERROR #${seq}] ${entry.etiqueta}: ${msg}`);

      // Ante error HTTP en un movimiento normal, desarmar e intentar STOP si no era ya un STOP
      if (!isPriorityStop) {
        this.armed = false;
        this.clearPendingGestureTimers();
        this.onLog("warn", "Control desarmado automáticamente tras error HTTP (requiere rearme manual).");
        if (this.apiAvailable && err?.status !== 403 && err?.status !== 401) {
          this.inFlight = false;
          this.triggerDispatch("DETENER", {
            isPriorityStop: true,
            reason: "Auto-STOP tras error HTTP",
            timestampMs: this.now(),
            forceEvenIfDisarmed: true,
          });
          return;
        }
      }
    } finally {
      this.inFlight = false;
      this.emitState();
    }
  }

  getSnapshot() {
    return {
      systemState: this.computeSystemState(),
      mode: this.mode,
      armed: this.armed,
      errorFlag: this.errorFlag,
      lastErrorReason: this.lastErrorReason,
      canArmRemote: this.canArmRemote(),
      apiAvailable: this.apiAvailable,
      wsAvailable: this.wsAvailable,
      activeCommand: this.activeCommand,
      candidateCommand: this.candidateCommand,
      stableConfirmMs: this.stableConfirmMs,
      lossTimeoutMs: this.lossTimeoutMs,
      lastRequested: this.lastRequested ? { ...this.lastRequested } : null,
      lastHttpResult: this.lastHttpResult ? { ...this.lastHttpResult } : null,
      lastWsEvent: this.lastWsEvent ? { ...this.lastWsEvent } : null,
    };
  }

  emitState() {
    this.onStateChange(this.getSnapshot());
  }
}
