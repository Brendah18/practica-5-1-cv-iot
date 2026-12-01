/**
 * @file command-controller.js
 * Máquina de estados determinista, filtro de estabilidad (Hold-Time Debounce)
 * y enclavamiento de estado único (State Latch) para control IoT por visión.
 *
 * GARANTÍAS DE CONTROL SEGURO (100 % puro, sin dependencias de DOM):
 * - Inicia DESARMADO y en modo SIMULACIÓN LOCAL (`mode: "LOCAL"`).
 * - Impide habilitar envío real (`mode: "REMOTE"`) si API o WSS no están disponibles.
 * - Hold-Time Debounce de 350 ms (ajustable): ignora posturas intermedias de transición
 *   menores a 350 ms; cero ráfagas de comandos intermedios.
 * - Enclavamiento de Estado Único (`ultimoComandoEnviado`): envía una sola vez al confirmar
 *   un cambio de comando y mantiene el estado retenido al bajar las manos o entrar en zona neutra,
 *   hasta confirmar otro gesto distinto (350 ms), puño cerrado (120 ms) o botón DETENER (0 ms).
 * - Prioridad rápida de paro: puño cerrado / conflicto en 120 ms (evita falsos paros de 1 frame)
 *   y botón físico DETENER PRIORITARIO / Espacio / Esc en 0 ms inmediato; sin duplicados si ya
 *   está detenido (`ultimoComandoEnviado === "DETENER"`).
 * - Ante cierre de cámara, pestaña oculta, error HTTP/WSS o desconexión: desarma, solicita STOP
 *   si hay canal disponible y descarta cualquier estado pendiente (CERO reproducción tras reconectar).
 */

import { OFFICIAL_CATALOG, SAFETY_DEFAULTS } from "./config.js";

function createIdleConfirmProgress(thresholdMs = SAFETY_DEFAULTS.STABLE_CONFIRM_MS) {
  return {
    active: false,
    command: null,
    label: "",
    elapsedMs: 0,
    thresholdMs,
    percent: 0,
    isStop: false,
  };
}

export class CommandController {
  /**
   * @param {object} deps
   * @param {function(object): Promise<object>} [deps.sendRemoteCommand] Adaptador REST inyectable
   * @param {function(object): void} [deps.onStateChange] Callback de actualización de estado UI
   * @param {function(string, string, object?): void} [deps.onLog] Callback de bitácora acotada
   * @param {function(): number} [deps.now] Reloj monotónico inyectable para pruebas deterministas
   * @param {boolean} [deps.latchMode] Retención de estado único (true por defecto)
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

    // Parámetros ajustables de estabilidad, enclavamiento y seguridad
    this.stableConfirmMs = SAFETY_DEFAULTS.STABLE_CONFIRM_MS; // 450 ms para comandos 01..12
    this.stopConfirmMs = SAFETY_DEFAULTS.STOP_CONFIRM_MS; // 150 ms para puño visual 13 DETENER
    this.latchMode = typeof deps.latchMode === "boolean" ? deps.latchMode : SAFETY_DEFAULTS.LATCH_MODE_DEFAULT;
    this.maxPalmVelocityPerSec = SAFETY_DEFAULTS.MAX_PALM_VELOCITY_PER_SEC;
    this.lossTimeoutMs = SAFETY_DEFAULTS.TRACKING_LOSS_STOP_MS;
    this.discreteCooldownMs = SAFETY_DEFAULTS.DISCRETE_COOLDOWN_MS;

    // Estado determinista de Hold-Time Debounce, estabilidad de movimiento y progreso visual
    this.candidateCommand = null;
    this.candidateSinceMs = null;
    this.lossOrAmbiguousSinceMs = null;
    this.movingTooFast = false;
    this._prevPalmTrack = { side: null, x: null, y: null, ts: null };
    this.confirmProgress = createIdleConfirmProgress(this.stableConfirmMs);

    // Enclavamiento de Estado Único (State Latch) + trazabilidad separada
    this.ultimoComandoEnviado = null;
    this.activeCommand = null;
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
    if (this.errorFlag) return "ERROR";
    if (this.inFlight && this.mode === "REMOTE") return "ENVIANDO";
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

  setTimings({ stableConfirmMs, stopConfirmMs, lossTimeoutMs }) {
    if (Number.isFinite(stableConfirmMs) && stableConfirmMs >= 50 && stableConfirmMs <= 2000) {
      this.stableConfirmMs = Math.round(stableConfirmMs);
    }
    if (Number.isFinite(stopConfirmMs) && stopConfirmMs >= 0 && stopConfirmMs <= 1000) {
      this.stopConfirmMs = Math.round(stopConfirmMs);
    }
    if (Number.isFinite(lossTimeoutMs) && lossTimeoutMs >= 50 && lossTimeoutMs <= 2000) {
      this.lossTimeoutMs = Math.round(lossTimeoutMs);
    }
    this.emitState();
  }

  setLatchMode(enabled) {
    this.latchMode = Boolean(enabled);
    this.lossOrAmbiguousSinceMs = null;
    this.onLog(
      "info",
      this.latchMode
        ? "Enclavamiento de Estado Único ACTIVADO: el último comando permanece retenido al bajar las manos (usa puño 120 ms o STOP para detener)."
        : `Auto-STOP por pérdida activado (${this.lossTimeoutMs} ms sin manos -> DETENER).`
    );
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
    // Al cambiar de modo siempre inicia desarmado, limpia error previo y reinicia el enclavamiento
    this.mode = target;
    this.armed = false;
    this.errorFlag = false;
    this.lastErrorReason = null;
    this.ultimoComandoEnviado = null;
    this.activeCommand = null;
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
      const hadActiveMovement = this.ultimoComandoEnviado && this.ultimoComandoEnviado !== "DETENER";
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
      // Limpia enclavamiento previo al armar para que el primer gesto confirmado siempre se envíe
      this.ultimoComandoEnviado = null;
      this.activeCommand = null;
    }
    this.clearPendingGestureTimers();
    this.onLog(
      target ? "success" : "info",
      target
        ? `Control ${this.mode === "REMOTE" ? "REAL (REST+WSS)" : "LOCAL (Simulación)"} ARMADO (Hold-Time ${this.stableConfirmMs} ms · STOP puño ${this.stopConfirmMs} ms · Retención ${this.latchMode ? "ON" : "OFF"}).`
        : "Control desarmado."
    );
    this.emitState();
    return { ok: true, armed: this.armed };
  }

  clearPendingGestureTimers() {
    this.candidateCommand = null;
    this.candidateSinceMs = null;
    this.lossOrAmbiguousSinceMs = null;
    this.movingTooFast = false;
    this.confirmProgress = createIdleConfirmProgress(this.stableConfirmMs);
  }

  /**
   * Filtro anti-movimientos ajenos: evalúa si la mano se está moviendo demasiado rápido
   * (al saludar, rascarse o hablar) en fotogramas reales de video (<250 ms entre frames).
   */
  checkPalmVelocity(evalResult, timestampMs) {
    const leftCenter = evalResult?.hands?.LEFT?.metrics?.palmCenter;
    const rightCenter = evalResult?.hands?.RIGHT?.metrics?.palmCenter;
    const side = leftCenter && !rightCenter ? "LEFT" : rightCenter && !leftCenter ? "RIGHT" : null;
    const center = side === "LEFT" ? leftCenter : side === "RIGHT" ? rightCenter : null;

    if (!center || !Number.isFinite(center.x) || !Number.isFinite(center.y)) {
      this._prevPalmTrack = { side: null, x: null, y: null, ts: null };
      this.movingTooFast = false;
      return false;
    }

    const prev = this._prevPalmTrack;
    let tooFast = false;
    if (prev.side === side && prev.ts !== null && prev.x !== null && prev.y !== null) {
      const dtMs = timestampMs - prev.ts;
      if (dtMs > 5 && dtMs < 250) {
        const dist = Math.hypot(center.x - prev.x, center.y - prev.y);
        const velPerSec = dist / (dtMs / 1000);
        if (velPerSec > this.maxPalmVelocityPerSec) {
          tooFast = true;
        }
      }
    }

    this._prevPalmTrack = { side, x: center.x, y: center.y, ts: timestampMs };
    this.movingTooFast = tooFast;
    return tooFast;
  }

  updateConfirmProgress(commandName, elapsedMs, thresholdMs, isStop = false) {
    const entry = this.resolveCommandEntry(commandName);
    const safeThresh = Math.max(1, thresholdMs);
    const clampedElapsed = Math.max(0, Math.min(elapsedMs, safeThresh));
    this.confirmProgress = {
      active: true,
      command: commandName,
      label: entry?.etiqueta || commandName,
      elapsedMs: Math.round(clampedElapsed),
      thresholdMs: Math.round(safeThresh),
      percent: Math.min(100, Math.round((clampedElapsed / safeThresh) * 100)),
      isStop,
    };
  }

  /**
   * Procesa el resultado de un fotograma evaluado por GestureEngine.
   * Implementa:
   * 1. Prioridad rápida (120 ms) para Puño cerrado / Conflicto (13 - DETENER), sin duplicados.
   * 2. Enclavamiento de Estado Único (State Latch): ante manos fuera / neutras / ambiguas
   *    retiene `ultimoComandoEnviado` sin enviar DETENER automático (salvo que latchMode=false).
   * 3. Hold-Time Debounce continuo de 350 ms para comandos 01..12; cualquier postura intermedia
   *    de transición menor a 350 ms se descarta por completo sin generar ráfagas.
   */
  processFrame(evalResult, timestampMs = this.now()) {
    if (!evalResult) return { action: "NONE" };

    // 1. Gesto de paro visual (Puño cerrado o conflicto simultáneo -> 13 DETENER con confirmación rápida 150 ms)
    if (evalResult.priorityImmediate && evalResult.command === "DETENER") {
      this.lossOrAmbiguousSinceMs = null;
      this.movingTooFast = false;

      // Si ya estamos detenidos, NO repetir envíos redundantes de DETENER
      if (this.ultimoComandoEnviado === "DETENER") {
        this.candidateCommand = null;
        this.candidateSinceMs = null;
        this.confirmProgress = createIdleConfirmProgress(this.stopConfirmMs);
        return { action: "HOLD_STOP", command: "DETENER" };
      }

      if (this.stopConfirmMs <= 0) {
        this.clearPendingGestureTimers();
        this.triggerDispatch("DETENER", {
          isPriorityStop: true,
          reason: evalResult.reason || "STOP prioritario inmediato",
          timestampMs,
        });
        return { action: "DISPATCH_PRIORITY_STOP", command: "DETENER" };
      }

      if (this.candidateCommand !== "DETENER") {
        this.candidateCommand = "DETENER";
        this.candidateSinceMs = timestampMs;
        this.updateConfirmProgress("DETENER", 0, this.stopConfirmMs, true);
        return {
          action: "CONFIRMING_STOP",
          candidate: "DETENER",
          elapsedMs: 0,
          thresholdMs: this.stopConfirmMs,
        };
      }

      const stopElapsed = timestampMs - (this.candidateSinceMs ?? timestampMs);
      if (stopElapsed < this.stopConfirmMs) {
        this.updateConfirmProgress("DETENER", stopElapsed, this.stopConfirmMs, true);
        return {
          action: "CONFIRMING_STOP",
          candidate: "DETENER",
          elapsedMs: Math.round(stopElapsed),
          thresholdMs: this.stopConfirmMs,
        };
      }

      // Puño/conflicto confirmado >= 120 ms -> despacha 13 DETENER una sola vez
      this.clearPendingGestureTimers();
      this.triggerDispatch("DETENER", {
        isPriorityStop: true,
        reason: `${evalResult.reason || "Puño cerrado (STOP)"} (${Math.round(stopElapsed)} ms)`,
        timestampMs,
      });
      return { action: "DISPATCH_PRIORITY_STOP", command: "DETENER" };
    }

    // 2. Sin manos, postura ambigua o zona muerta neutra (SIN_GESTO)
    if (
      evalResult.status === "NO_HANDS" ||
      evalResult.status === "AMBIGUOUS" ||
      evalResult.status === "NEUTRAL" ||
      !evalResult.command
    ) {
      // Cualquier gesto candidato incompleto (< 450 ms) se cancela de inmediato
      this.candidateCommand = null;
      this.candidateSinceMs = null;
      this.movingTooFast = false;
      this.confirmProgress = createIdleConfirmProgress(this.stableConfirmMs);

      // MODO ENCLAVAMIENTO DE ESTADO ÚNICO (PREDETERMINADO):
      // NO enviar DETENER automáticamente; mantener retenido `ultimoComandoEnviado`
      if (this.latchMode) {
        this.lossOrAmbiguousSinceMs = null;
        if (this.ultimoComandoEnviado && this.ultimoComandoEnviado !== "DETENER") {
          return {
            action: "LATCH_RETAINED",
            command: this.ultimoComandoEnviado,
          };
        }
        return { action: "IDLE", command: this.ultimoComandoEnviado };
      }

      // Modo opcional Auto-STOP por pérdida (solo si el usuario desactiva manualmente el enclavamiento)
      if (this.ultimoComandoEnviado && this.ultimoComandoEnviado !== "DETENER") {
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

    // 3. Gesto activo del catálogo (01..12)
    this.lossOrAmbiguousSinceMs = null;
    const targetCmd = evalResult.command;

    // Filtro anti-movimientos ajenos: si la mano se está desplazando rápido, no avanzar confirmación
    if (this.checkPalmVelocity(evalResult, timestampMs)) {
      this.candidateCommand = null;
      this.candidateSinceMs = null;
      this.confirmProgress = createIdleConfirmProgress(this.stableConfirmMs);
      return { action: "MOVING_TOO_FAST", command: this.ultimoComandoEnviado };
    }

    // Enclavamiento de Estado Único: si ya es el último comando enviado, NO reenviar ni re-confirmar
    if (this.ultimoComandoEnviado === targetCmd) {
      this.candidateCommand = null;
      this.candidateSinceMs = null;
      this.confirmProgress = createIdleConfirmProgress(this.stableConfirmMs);
      return { action: "HOLD_ACTIVE", command: targetCmd };
    }

    // Hold-Time Debounce continuo de 350 ms antes de aceptar un cambio de comando
    if (this.candidateCommand !== targetCmd) {
      this.candidateCommand = targetCmd;
      this.candidateSinceMs = timestampMs;
      this.updateConfirmProgress(targetCmd, 0, this.stableConfirmMs, false);
      return {
        action: "CONFIRMING",
        candidate: targetCmd,
        elapsedMs: 0,
        thresholdMs: this.stableConfirmMs,
      };
    }

    const stableElapsed = timestampMs - (this.candidateSinceMs ?? timestampMs);
    if (stableElapsed < this.stableConfirmMs) {
      this.updateConfirmProgress(targetCmd, stableElapsed, this.stableConfirmMs, false);
      return {
        action: "CONFIRMING",
        candidate: targetCmd,
        elapsedMs: Math.round(stableElapsed),
        thresholdMs: this.stableConfirmMs,
      };
    }

    // Gesto confirmado de forma continua durante >= 350 ms
    const entry = this.resolveCommandEntry(targetCmd);
    if (!entry) {
      this.clearPendingGestureTimers();
      this.onLog("error", `Comando rechazado: "${targetCmd}" no existe en el catálogo oficial.`);
      return { action: "REJECTED_INVALID_CATALOG", command: targetCmd };
    }

    // Cooldown de seguridad para comandos discretos (Luz / Sonido / Velocidad)
    if (
      entry.discreto &&
      this.lastDispatchedCommand === targetCmd &&
      timestampMs - this.lastDispatchTimeMs < this.discreteCooldownMs
    ) {
      this.confirmProgress = createIdleConfirmProgress(this.stableConfirmMs);
      return { action: "COOLDOWN", command: targetCmd };
    }

    this.clearPendingGestureTimers();
    this.triggerDispatch(targetCmd, {
      isPriorityStop: false,
      reason: `Gesto confirmado (${Math.round(stableElapsed)} ms): ${evalResult.gestureLabel}`,
      timestampMs,
    });

    return { action: "DISPATCHED", command: targetCmd };
  }

  /**
   * Botón físico/UI DETENER PRIORITARIO (o atajo Espacio/Escape).
   * Siempre tiene prioridad inmediata (0 ms), invalida respuestas tardías y fija ultimoComandoEnviado = "DETENER".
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
    const hadActiveMovement = this.ultimoComandoEnviado && this.ultimoComandoEnviado !== "DETENER";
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
      this.ultimoComandoEnviado = "DETENER";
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
   * Despacha la transición confirmada hacia simulación local o REST real (exactamente 1 envío por cambio).
   */
  async triggerDispatch(commandName, { isPriorityStop, reason, timestampMs, forceEvenIfDisarmed = false }) {
    const entry = this.resolveCommandEntry(commandName);
    if (!entry) {
      this.onLog("error", `Comando "${commandName}" ausente en catálogo; envío cancelado.`);
      return;
    }

    // Si está desarmado y NO es un STOP forzado de seguridad, solo actualiza vista previa local sin enviar
    if (!this.armed && !forceEvenIfDisarmed) {
      this.ultimoComandoEnviado = entry.nombre;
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

    // Enclavar estado único inmediatamente para bloquear ráfagas mientras se envía
    this.ultimoComandoEnviado = entry.nombre;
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
        `[LOCAL #${seq}] Enclavado ${entry.etiqueta} (${reason})`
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
        detail: `Aceptado por FastAPI (#${seq}) · Estado retenido: ${entry.nombre}`,
        at: new Date().toISOString(),
      };
      this.onLog(
        "success",
        `[HTTP ${response?.status ?? 200} #${seq}] ${entry.etiqueta} enclavado y aceptado por API (esperando eco WSS).`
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
      latchMode: this.latchMode,
      errorFlag: this.errorFlag,
      lastErrorReason: this.lastErrorReason,
      canArmRemote: this.canArmRemote(),
      apiAvailable: this.apiAvailable,
      wsAvailable: this.wsAvailable,
      ultimoComandoEnviado: this.ultimoComandoEnviado,
      activeCommand: this.activeCommand,
      candidateCommand: this.candidateCommand,
      movingTooFast: this.movingTooFast,
      confirmProgress: { ...this.confirmProgress },
      stableConfirmMs: this.stableConfirmMs,
      stopConfirmMs: this.stopConfirmMs,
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
