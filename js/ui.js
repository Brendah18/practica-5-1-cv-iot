/**
 * @file ui.js
 * Capa de interfaz de usuario accesible y segura (DOM puro).
 *
 * REGLAS ESTRICTAS DE SEGURIDAD:
 * - PROHIBIDO usar `innerHTML` con datos remotos o dinámicos: todo texto usa `textContent`
 *   y creación segura de nodos (`document.createElement`).
 * - Distingue explícitamente las 4 etapas:
 *   1) Gesto detectado (CV local + score heurístico geométrico separado de lateralidad)
 *   2) Comando solicitado (máquina de estados)
 *   3) Aceptación HTTP (REST FastAPI)
 *   4) Último evento WSS recibido (con aviso explícito de que no garantiza movimiento físico).
 * - Consola acotada con marca de hora (`HH:MM:SS.mmm`).
 */

import { SAFETY_DEFAULTS } from "./config.js";

function formatClock(date = new Date()) {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

export class UiController {
  constructor() {
    this.maxLogs = SAFETY_DEFAULTS.MAX_CONSOLE_LOGS;
    this.el = {
      // Indicadores de infraestructura
      badgeApi: document.getElementById("badge-api-status"),
      badgeWs: document.getElementById("badge-ws-status"),
      badgeRds: document.getElementById("badge-rds-status"),
      badgeUser: document.getElementById("badge-auth-user"),
      bannerSsl: document.getElementById("banner-ssl-hint"),
      linkSslAuthorize: document.getElementById("link-ssl-authorize"),
      linkSwagger: document.getElementById("link-swagger-docs"),

      // Controles de sesión / endpoints
      btnOpenAuth: document.getElementById("btn-open-auth"),
      btnLogout: document.getElementById("btn-logout"),
      btnRefreshHealth: document.getElementById("btn-refresh-health"),
      btnReconnectWs: document.getElementById("btn-reconnect-ws"),
      formEndpoints: document.getElementById("form-endpoints"),
      inputApiUrl: document.getElementById("input-api-url"),
      inputWsUrl: document.getElementById("input-ws-url"),
      inputVehicleId: document.getElementById("input-vehicle-id"),
      lblEndpointsMsg: document.getElementById("lbl-endpoints-msg"),

      // Modal / panel Auth
      formLogin: document.getElementById("form-cv-login"),
      inputLoginEmail: document.getElementById("cv-login-email"),
      inputLoginPassword: document.getElementById("cv-login-password"),
      btnLoginSubmit: document.getElementById("btn-cv-login-submit"),
      btnGuestAccess: document.getElementById("btn-cv-guest-access"),
      alertLoginError: document.getElementById("cv-login-error"),

      // Escenario cámara + Canvas
      video: document.getElementById("cv-video"),
      canvas: document.getElementById("cv-canvas"),
      cameraPlaceholder: document.getElementById("camera-placeholder"),
      lblCameraState: document.getElementById("lbl-camera-state"),
      lblMpState: document.getElementById("lbl-mp-state"),
      lblFps: document.getElementById("lbl-fps"),

      // Botones principales de operación segura
      btnStartCamera: document.getElementById("btn-start-camera"),
      btnStopCamera: document.getElementById("btn-stop-camera"),
      btnCalibrate: document.getElementById("btn-calibrate"),
      btnResetCal: document.getElementById("btn-reset-calibration"),
      btnModeLocal: document.getElementById("btn-mode-local"),
      btnModeRemote: document.getElementById("btn-mode-remote"),
      btnToggleArm: document.getElementById("btn-toggle-arm"),
      btnPriorityStop: document.getElementById("btn-priority-stop"),
      badgeModeState: document.getElementById("badge-mode-state"),
      badgeArmState: document.getElementById("badge-arm-state"),
      badgeSystemState: document.getElementById("badge-system-state"),
      lblCalibrationState: document.getElementById("lbl-calibration-state"),
      latchBanner: document.getElementById("latch-banner"),
      lblLatchStatus: document.getElementById("lbl-latch-status"),
      lblConfirmStatus: document.getElementById("lbl-confirm-status"),
      barConfirmProgress: document.getElementById("bar-confirm-progress"),
      chkLatchMode: document.getElementById("chk-latch-mode"),
      coachBox: document.getElementById("coach-feedback-box"),
      lblCoachTitle: document.getElementById("lbl-coach-title"),
      lblCoachHint: document.getElementById("lbl-coach-hint"),
      btnCoachClear: document.getElementById("btn-coach-clear"),
      coachGrid: document.getElementById("coach-gesture-grid"),

      // Telemetría de manos (Izquierda / Derecha) con coordenadas x,y,z
      leftHandBadge: document.getElementById("left-hand-badge"),
      leftHandGesture: document.getElementById("left-hand-gesture"),
      leftHandMeta: document.getElementById("left-hand-meta"),
      leftHandCoords: document.getElementById("left-hand-coords"),
      leftHandScores: document.getElementById("left-hand-scores"),
      rightHandBadge: document.getElementById("right-hand-badge"),
      rightHandGesture: document.getElementById("right-hand-gesture"),
      rightHandMeta: document.getElementById("right-hand-meta"),
      rightHandCoords: document.getElementById("right-hand-coords"),
      rightHandScores: document.getElementById("right-hand-scores"),

      // Cadena separada de 4 etapas (Gesto -> Solicitud -> HTTP -> WSS)
      stageGestureState: document.getElementById("stage-gesture-state"),
      stageGestureDetail: document.getElementById("stage-gesture-detail"),
      stageRequestedCmd: document.getElementById("stage-requested-cmd"),
      stageRequestedDetail: document.getElementById("stage-requested-detail"),
      stageHttpStatus: document.getElementById("stage-http-status"),
      stageHttpDetail: document.getElementById("stage-http-detail"),
      stageWsEvent: document.getElementById("stage-ws-event"),
      stageWsDetail: document.getElementById("stage-ws-detail"),

      // Controles ajustables de umbrales y tiempos
      rangeStableMs: document.getElementById("range-stable-ms"),
      valStableMs: document.getElementById("val-stable-ms"),
      rangeLossMs: document.getElementById("range-loss-ms"),
      valLossMs: document.getElementById("val-loss-ms"),
      rangeTiltDeg: document.getElementById("range-tilt-deg"),
      valTiltDeg: document.getElementById("val-tilt-deg"),
      rangePinchRatio: document.getElementById("range-pinch-ratio"),
      valPinchRatio: document.getElementById("val-pinch-ratio"),

      // Consola acotada
      consoleList: document.getElementById("cv-console-list"),
      btnClearConsole: document.getElementById("btn-clear-console"),
      lblConsoleCount: document.getElementById("lbl-console-count"),

      // Simulador sintético rápido (pruebas sin cámara ni hardware)
      simButtons: document.querySelectorAll("[data-sim-gesture]"),
    };
  }

  /**
   * Agrega una entrada a la consola acotada usando exclusivamente `createElement` y `textContent`.
   */
  log(level = "info", message = "") {
    if (!this.el.consoleList) return;

    const entry = document.createElement("div");
    entry.className = `console-line console-${level}`;

    const timeSpan = document.createElement("span");
    timeSpan.className = "console-time";
    timeSpan.textContent = `[${formatClock()}]`;

    const levelSpan = document.createElement("span");
    levelSpan.className = "console-level";
    levelSpan.textContent = String(level).toUpperCase();

    const msgSpan = document.createElement("span");
    msgSpan.className = "console-msg";
    msgSpan.textContent = String(message);

    entry.appendChild(timeSpan);
    entry.appendChild(levelSpan);
    entry.appendChild(msgSpan);

    this.el.consoleList.prepend(entry);

    while (this.el.consoleList.children.length > this.maxLogs) {
      this.el.consoleList.removeChild(this.el.consoleList.lastElementChild);
    }

    if (this.el.lblConsoleCount) {
      this.el.lblConsoleCount.textContent = `${this.el.consoleList.children.length}/${this.maxLogs}`;
    }
  }

  clearConsole() {
    if (!this.el.consoleList) return;
    while (this.el.consoleList.firstChild) {
      this.el.consoleList.removeChild(this.el.consoleList.firstChild);
    }
    if (this.el.lblConsoleCount) {
      this.el.lblConsoleCount.textContent = `0/${this.maxLogs}`;
    }
  }

  setRuntimeFields(runtimeConfig) {
    if (this.el.inputApiUrl) this.el.inputApiUrl.value = runtimeConfig.API_BASE_URL;
    if (this.el.inputWsUrl) this.el.inputWsUrl.value = runtimeConfig.WS_BASE_URL;
    if (this.el.inputVehicleId) this.el.inputVehicleId.value = String(runtimeConfig.VEHICLE_ID);
    if (this.el.linkSwagger) {
      this.el.linkSwagger.href = `${runtimeConfig.API_BASE_URL}/docs`;
    }
    if (this.el.linkSslAuthorize) {
      this.el.linkSslAuthorize.href = `${runtimeConfig.API_BASE_URL}/docs`;
    }
  }

  setEndpointsMessage(text, isError = false) {
    if (!this.el.lblEndpointsMsg) return;
    this.el.lblEndpointsMsg.textContent = text;
    this.el.lblEndpointsMsg.className = isError ? "small text-danger fw-bold mt-1" : "small text-success fw-bold mt-1";
  }

  updateApiIndicator(status, detail = "") {
    if (!this.el.badgeApi) return;
    if (status === "online") {
      this.el.badgeApi.className = "status-pill pill-online";
      this.el.badgeApi.textContent = "API: En línea";
      this.el.bannerSsl?.classList.add("d-none");
    } else if (status === "checking") {
      this.el.badgeApi.className = "status-pill pill-warn";
      this.el.badgeApi.textContent = "API: Comprobando...";
    } else {
      this.el.badgeApi.className = "status-pill pill-offline";
      this.el.badgeApi.textContent = "API: No disponible";
      this.el.badgeApi.title = detail || "API inaccesible";
      this.el.bannerSsl?.classList.remove("d-none");
    }
  }

  updateWsIndicator(status, detail = "") {
    if (!this.el.badgeWs) return;
    if (status === "online") {
      this.el.badgeWs.className = "status-pill pill-online";
      this.el.badgeWs.textContent = "WSS: En línea";
    } else if (status === "connecting" || status === "reconnecting") {
      this.el.badgeWs.className = "status-pill pill-warn";
      this.el.badgeWs.textContent = status === "connecting" ? "WSS: Conectando..." : "WSS: Reconectando...";
    } else {
      this.el.badgeWs.className = "status-pill pill-offline";
      this.el.badgeWs.textContent = "WSS: Desconectado";
    }
    this.el.badgeWs.title = detail || "";
  }

  updateRdsIndicator(status) {
    if (!this.el.badgeRds) return;
    if (status === "online") {
      this.el.badgeRds.className = "status-pill pill-online";
      this.el.badgeRds.textContent = "RDS: Disponible";
    } else if (status === "offline") {
      this.el.badgeRds.className = "status-pill pill-offline";
      this.el.badgeRds.textContent = "RDS: No disponible";
    } else {
      // Requisito explícito: si no hay diagnóstico RDS mostrar "Sin verificar"
      this.el.badgeRds.className = "status-pill pill-neutral";
      this.el.badgeRds.textContent = "RDS: Sin verificar";
    }
  }

  updateAuthUser(user) {
    if (!this.el.badgeUser) return;
    if (user) {
      const name = String(user.nombre_completo || user.email || "Autenticado");
      const role = String(user.rol || "USUARIO").toUpperCase();
      this.el.badgeUser.textContent = `${name} (${role})`;
      this.el.badgeUser.className = "status-pill pill-online";
      this.el.btnLogout?.classList.remove("d-none");
    } else {
      this.el.badgeUser.textContent = "Sin sesión (Solo lectura/local)";
      this.el.badgeUser.className = "status-pill pill-neutral";
      this.el.btnLogout?.classList.add("d-none");
    }
  }

  showLoginError(msg) {
    if (!this.el.alertLoginError) return;
    if (msg) {
      this.el.alertLoginError.textContent = String(msg);
      this.el.alertLoginError.classList.remove("d-none");
    } else {
      this.el.alertLoginError.textContent = "";
      this.el.alertLoginError.classList.add("d-none");
    }
  }

  setCameraRunning(isRunning, stateText = "") {
    if (this.el.btnStartCamera) this.el.btnStartCamera.disabled = isRunning;
    if (this.el.btnStopCamera) this.el.btnStopCamera.disabled = !isRunning;
    if (this.el.btnCalibrate) this.el.btnCalibrate.disabled = !isRunning;
    if (this.el.cameraPlaceholder) {
      this.el.cameraPlaceholder.classList.toggle("d-none", isRunning);
    }
    if (this.el.lblCameraState) {
      this.el.lblCameraState.textContent = stateText || (isRunning ? "Cámara activa (solo local)" : "Cámara cerrada");
    }
  }

  setMediaPipeStatus(text) {
    if (this.el.lblMpState) {
      this.el.lblMpState.textContent = String(text);
    }
  }

  setFps(fps) {
    if (this.el.lblFps) {
      this.el.lblFps.textContent = `${Number(fps).toFixed(1)} FPS`;
    }
  }

  updateCalibrationStatus(cal) {
    if (!this.el.lblCalibrationState) return;
    if (cal?.calibrated) {
      this.el.lblCalibrationState.textContent = `Calibrado · ángulo ${cal.neutralAngleDeg.toFixed(1)}° · centro (${cal.neutralCenter.x.toFixed(2)}, ${cal.neutralCenter.y.toFixed(2)}) · palma ${cal.neutralPalmSize.toFixed(2)}`;
      this.el.lblCalibrationState.className = "small fw-bold text-success";
    } else {
      this.el.lblCalibrationState.textContent = "Sin calibrar (usando centro base -90°; pulsa Calibrar con mano izquierda neutra)";
      this.el.lblCalibrationState.className = "small text-muted";
    }
  }

  /**
   * Actualiza los paneles de ambas manos y la etapa 1 (Gesto detectado) en cada ciclo de inferencia.
   */
  renderVisionEvaluation(evalResult) {
    if (!evalResult) return;

    // Etapa 1: Estado del gesto detectado
    if (this.el.stageGestureState) {
      const cmdTag = evalResult.command ? `${evalResult.command} (${evalResult.status})` : evalResult.status;
      this.el.stageGestureState.textContent = cmdTag;
    }
    if (this.el.stageGestureDetail) {
      const heur = Math.round((evalResult.heuristicScore ?? 0) * 100);
      this.el.stageGestureDetail.textContent = `${evalResult.gestureLabel} · Score heurístico geométrico: ${heur}%`;
    }

    // Mano IZQUIERDA (Desplazamiento)
    const left = evalResult.hands?.LEFT;
    if (left) {
      if (this.el.leftHandBadge) {
        this.el.leftHandBadge.textContent = left.command || left.status;
        this.el.leftHandBadge.className = left.command ? "badge bg-info text-dark" : "badge bg-secondary";
      }
      if (this.el.leftHandGesture) this.el.leftHandGesture.textContent = left.gestureLabel;
      if (this.el.leftHandMeta) {
        const d = left.details || {};
        this.el.leftHandMeta.textContent = `Vector 0→9: ${left.metrics.palmVector.angleDeg}° (Δ ${d.deltaAngleDeg ?? 0}°) · ΔY: ${d.verticalOffset ?? 0} · Palma: ${left.metrics.palmSize}`;
      }
      if (this.el.leftHandCoords) {
        const w0 = left.metrics.keyCoords?.wrist0;
        const m9 = left.metrics.keyCoords?.middleMcp9;
        this.el.leftHandCoords.textContent = w0 && m9
          ? `0(x:${w0.x}, y:${w0.y}, z:${w0.z}) · 9(x:${m9.x}, y:${m9.y}, z:${m9.z})`
          : "Coords (x,y,z): --";
      }
      if (this.el.leftHandScores) {
        const lat = left.handednessScore !== null ? `${Math.round(left.handednessScore * 100)}%` : "N/D";
        const heur = `${Math.round((left.heuristicScore ?? 0) * 100)}%`;
        this.el.leftHandScores.textContent = `Lateralidad MediaPipe: ${lat} | Score heurístico (no prob.): ${heur}`;
      }
    } else {
      if (this.el.leftHandBadge) {
        this.el.leftHandBadge.textContent = "Ausente";
        this.el.leftHandBadge.className = "badge bg-light text-muted border";
      }
      if (this.el.leftHandGesture) this.el.leftHandGesture.textContent = "Sin mano izquierda visible";
      if (this.el.leftHandMeta) this.el.leftHandMeta.textContent = "Vector 0→9: -- · ΔY: -- · Palma: --";
      if (this.el.leftHandCoords) this.el.leftHandCoords.textContent = "Coords 0/9 (x,y,z): --";
      if (this.el.leftHandScores) this.el.leftHandScores.textContent = "Lateralidad MediaPipe: -- | Score heurístico: --";
    }

    // Mano DERECHA (Mecanismos)
    const right = evalResult.hands?.RIGHT;
    if (right) {
      if (this.el.rightHandBadge) {
        this.el.rightHandBadge.textContent = right.command || right.status;
        this.el.rightHandBadge.className = right.command ? "badge bg-primary" : "badge bg-secondary";
      }
      if (this.el.rightHandGesture) this.el.rightHandGesture.textContent = right.gestureLabel;
      if (this.el.rightHandMeta) {
        this.el.rightHandMeta.textContent = `Dedos ext.: ${right.metrics.totalExtendedCount} · Pinza 4↔8 / palma: ${right.metrics.pinchRatio} · Índice PIP: ${right.metrics.fingers.index.pipAngle}°`;
      }
      if (this.el.rightHandCoords) {
        const t4 = right.metrics.keyCoords?.thumb4;
        const i8 = right.metrics.keyCoords?.index8;
        this.el.rightHandCoords.textContent = t4 && i8
          ? `4(x:${t4.x}, y:${t4.y}, z:${t4.z}) · 8(x:${i8.x}, y:${i8.y}, z:${i8.z})`
          : "Coords (x,y,z): --";
      }
      if (this.el.rightHandScores) {
        const lat = right.handednessScore !== null ? `${Math.round(right.handednessScore * 100)}%` : "N/D";
        const heur = `${Math.round((right.heuristicScore ?? 0) * 100)}%`;
        this.el.rightHandScores.textContent = `Lateralidad MediaPipe: ${lat} | Score heurístico (no prob.): ${heur}`;
      }
    } else {
      if (this.el.rightHandBadge) {
        this.el.rightHandBadge.textContent = "Ausente";
        this.el.rightHandBadge.className = "badge bg-light text-muted border";
      }
      if (this.el.rightHandGesture) this.el.rightHandGesture.textContent = "Sin mano derecha visible";
      if (this.el.rightHandMeta) this.el.rightHandMeta.textContent = "Dedos ext.: -- · Pinza 4↔8 / palma: -- · Índice PIP: --";
      if (this.el.rightHandCoords) this.el.rightHandCoords.textContent = "Coords 4/8 (x,y,z): --";
      if (this.el.rightHandScores) this.el.rightHandScores.textContent = "Lateralidad MediaPipe: -- | Score heurístico: --";
    }
  }

  /**
   * Actualiza botones de modo/armado y las etapas 2, 3 y 4 (Solicitado -> HTTP -> WSS).
   */
  renderControllerSnapshot(snap) {
    if (!snap) return;

    const isRemote = snap.mode === "REMOTE";
    if (this.el.btnModeLocal) {
      this.el.btnModeLocal.classList.toggle("active", !isRemote);
      this.el.btnModeLocal.setAttribute("aria-pressed", String(!isRemote));
    }
    if (this.el.btnModeRemote) {
      this.el.btnModeRemote.classList.toggle("active", isRemote);
      this.el.btnModeRemote.setAttribute("aria-pressed", String(isRemote));
      this.el.btnModeRemote.disabled = !snap.canArmRemote;
      this.el.btnModeRemote.title = snap.canArmRemote
        ? "Habilitar modo de envío real REST + WSS"
        : "Bloqueado: API REST y WSS deben estar en línea";
    }

    if (this.el.badgeModeState) {
      this.el.badgeModeState.textContent = isRemote ? "MODO: ENVÍO REAL (REST+WSS)" : "MODO: SIMULACIÓN LOCAL";
      this.el.badgeModeState.className = isRemote ? "badge bg-danger" : "badge bg-info text-dark";
    }

    if (this.el.badgeArmState) {
      this.el.badgeArmState.textContent = snap.armed ? "ENVÍO HABILITADO (ARMADO)" : "DESARMADO (SEGURO)";
      this.el.badgeArmState.className = snap.armed ? "badge badge-pastel-mint" : "badge badge-pastel-lilac";
    }

    if (this.el.badgeSystemState) {
      const st = snap.systemState || "DESARMADO";
      const clsMap = {
        DESARMADO: "badge badge-state-desarmado",
        LOCAL: "badge badge-state-local",
        ARMADO: "badge badge-state-armado",
        ENVIANDO: "badge badge-state-enviando",
        ERROR: "badge badge-state-error",
      };
      this.el.badgeSystemState.textContent = `ESTADO: ${st}`;
      this.el.badgeSystemState.className = clsMap[st] || "badge badge-state-desarmado";
    }

    if (this.el.btnToggleArm) {
      this.el.btnToggleArm.disabled = isRemote && !snap.canArmRemote && !snap.armed;
      this.el.btnToggleArm.textContent = snap.armed ? "Deshabilitar envío" : "Habilitar envío";
      this.el.btnToggleArm.className = snap.armed
        ? "btn btn-sm btn-warning fw-bold"
        : "btn btn-sm btn-success fw-bold";
      this.el.btnToggleArm.setAttribute("aria-pressed", String(snap.armed));
    }

    // Etapa 2: Comando solicitado
    if (snap.lastRequested) {
      if (this.el.stageRequestedCmd) {
        this.el.stageRequestedCmd.textContent = `#${snap.lastRequested.id_comando} · ${snap.lastRequested.nombre}`;
      }
      if (this.el.stageRequestedDetail) {
        this.el.stageRequestedDetail.textContent = `${snap.lastRequested.reason} · Modo: ${snap.lastRequested.mode} · Seq #${snap.lastRequested.seq}`;
      }
    } else {
      if (this.el.stageRequestedCmd) this.el.stageRequestedCmd.textContent = "En espera (Desarmado)";
      if (this.el.stageRequestedDetail) this.el.stageRequestedDetail.textContent = "Sin comando solicitado aún";
    }

    // Etapa 3: Aceptación HTTP
    if (snap.lastHttpResult) {
      if (this.el.stageHttpStatus) {
        this.el.stageHttpStatus.textContent = snap.lastHttpResult.status;
        this.el.stageHttpStatus.className =
          snap.lastHttpResult.ok === true
            ? "stage-value text-success"
            : snap.lastHttpResult.ok === false
              ? "stage-value text-danger"
              : "stage-value text-warning";
      }
      if (this.el.stageHttpDetail) {
        this.el.stageHttpDetail.textContent = snap.lastHttpResult.detail;
      }
    } else {
      if (this.el.stageHttpStatus) {
        this.el.stageHttpStatus.textContent = "Sin envío HTTP";
        this.el.stageHttpStatus.className = "stage-value text-muted";
      }
      if (this.el.stageHttpDetail) {
        this.el.stageHttpDetail.textContent = "En simulación local no se emiten peticiones POST";
      }
    }

    // Etapa 4: Último evento WSS recibido (correlacionado, sin atribuir movimiento físico)
    if (snap.lastWsEvent) {
      if (this.el.stageWsEvent) {
        const corr = snap.lastWsEvent.correlated ? "Correlacionado" : "Evento recibido";
        this.el.stageWsEvent.textContent = `${snap.lastWsEvent.evento}: ${snap.lastWsEvent.comando} (${corr})`;
      }
      if (this.el.stageWsDetail) {
        const idTxt = snap.lastWsEvent.id_comando !== null ? `ID #${snap.lastWsEvent.id_comando}` : "ID --";
        const origTxt = snap.lastWsEvent.origen ? ` · origen: ${snap.lastWsEvent.origen}` : "";
        this.el.stageWsDetail.textContent = `${idTxt}${origTxt} · ${snap.lastWsEvent.physicalDisclaimer}`;
      }
    } else {
      if (this.el.stageWsEvent) this.el.stageWsEvent.textContent = "Sin evento WSS";
      if (this.el.stageWsDetail) {
        this.el.stageWsDetail.textContent =
          "Conecta WSS para observar eventos en vivo (confirmación de red, no movimiento físico)";
      }
    }

    if (this.el.chkLatchMode) {
      this.el.chkLatchMode.checked = Boolean(snap.latchMode);
    }

    this.renderLatchAndConfirmBar(snap);
  }

  /**
   * Renderiza la barra de progreso de Hold-Time Debounce (350 ms / 120 ms STOP)
   * y el estado fijo del comando enclavado ("COMANDO ACTIVO (RETENIDO): ...").
   */
  renderLatchAndConfirmBar(snap) {
    if (!snap) return;
    const prog = snap.confirmProgress || { active: false, percent: 0 };
    const latched = snap.ultimoComandoEnviado;

    if (this.el.latchBanner) {
      this.el.latchBanner.classList.remove("latch-active", "latch-stopped");
      if (latched && latched !== "DETENER") {
        this.el.latchBanner.classList.add("latch-active");
      } else if (latched === "DETENER") {
        this.el.latchBanner.classList.add("latch-stopped");
      }
    }

    if (this.el.lblLatchStatus) {
      if (latched && latched !== "DETENER") {
        this.el.lblLatchStatus.textContent = snap.latchMode
          ? `COMANDO ACTIVO (RETENIDO): ${latched}`
          : `COMANDO ACTIVO: ${latched}`;
      } else if (latched === "DETENER") {
        this.el.lblLatchStatus.textContent = "COMANDO ACTIVO (RETENIDO): DETENER (Paro seguro)";
      } else {
        this.el.lblLatchStatus.textContent = `SIN COMANDO ACTIVO · Mantén un gesto ${snap.stableConfirmMs || 350} ms para confirmar (puño ${snap.stopConfirmMs || 120} ms)`;
      }
    }

    if (this.el.lblConfirmStatus) {
      if (prog.active && prog.command) {
        this.el.lblConfirmStatus.textContent = prog.isStop
          ? `Confirmando STOP: DETENER... (${prog.elapsedMs}/${prog.thresholdMs} ms)`
          : `Confirmando: ${prog.command}... (${prog.elapsedMs}/${prog.thresholdMs} ms)`;
        this.el.lblConfirmStatus.className = prog.isStop
          ? "badge bg-danger rounded-pill"
          : "badge rounded-pill";
        if (!prog.isStop) {
          this.el.lblConfirmStatus.style.background = "#be185d";
          this.el.lblConfirmStatus.style.color = "#ffffff";
        } else {
          this.el.lblConfirmStatus.style.background = "";
          this.el.lblConfirmStatus.style.color = "";
        }
      } else if (latched && latched !== "DETENER") {
        this.el.lblConfirmStatus.style.background = "";
        this.el.lblConfirmStatus.style.color = "";
        this.el.lblConfirmStatus.textContent = `Estado retenido: ${latched}`;
        this.el.lblConfirmStatus.className = "badge badge-pastel-mint rounded-pill";
      } else if (latched === "DETENER") {
        this.el.lblConfirmStatus.style.background = "";
        this.el.lblConfirmStatus.style.color = "";
        this.el.lblConfirmStatus.textContent = "Detenido (13 · DETENER)";
        this.el.lblConfirmStatus.className = "badge bg-danger rounded-pill";
      } else {
        this.el.lblConfirmStatus.style.background = "";
        this.el.lblConfirmStatus.style.color = "";
        this.el.lblConfirmStatus.textContent = "En espera";
        this.el.lblConfirmStatus.className = "badge badge-pastel-lilac rounded-pill";
      }
    }

    if (this.el.barConfirmProgress) {
      const pct = prog.active ? prog.percent : latched ? 100 : 0;
      this.el.barConfirmProgress.style.width = `${pct}%`;
      this.el.barConfirmProgress.parentElement?.setAttribute("aria-valuenow", String(pct));
      this.el.barConfirmProgress.classList.remove("bar-stop", "bar-latched");
      if (prog.active && prog.isStop) {
        this.el.barConfirmProgress.classList.add("bar-stop");
      } else if (!prog.active && latched && latched !== "DETENER") {
        this.el.barConfirmProgress.classList.add("bar-latched");
      } else if (!prog.active && latched === "DETENER") {
        this.el.barConfirmProgress.classList.add("bar-stop");
      }
    }
  }

  /**
   * Construye la cuadrícula visual interactiva de los 13 gestos usando solo DOM seguro (createElement/textContent).
   */
  initCoachGrid(guideList, onSelectTarget) {
    if (!this.el.coachGrid || !Array.isArray(guideList)) return;
    this.coachTileMap = new Map();
    while (this.el.coachGrid.firstChild) {
      this.el.coachGrid.removeChild(this.el.coachGrid.firstChild);
    }

    for (const item of guideList) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "coach-tile";
      btn.setAttribute("data-coach-cmd", item.command);

      const top = document.createElement("div");
      top.className = "coach-tile-top";

      const emoji = document.createElement("span");
      emoji.className = "coach-tile-emoji";
      emoji.textContent = item.emoji;

      const code = document.createElement("span");
      code.className = "coach-tile-code";
      code.textContent = `${item.id} · ${item.hand === "LEFT" ? "IZQ" : item.hand === "RIGHT" ? "DER" : "STOP"}`;

      top.appendChild(emoji);
      top.appendChild(code);

      const name = document.createElement("div");
      name.className = "coach-tile-name";
      name.textContent = item.shortName;

      const cue = document.createElement("div");
      cue.className = "coach-tile-cue";
      cue.textContent = item.cue;

      btn.appendChild(top);
      btn.appendChild(name);
      btn.appendChild(cue);

      btn.addEventListener("click", () => {
        if (typeof onSelectTarget === "function") onSelectTarget(item.command);
      });

      this.el.coachGrid.appendChild(btn);
      this.coachTileMap.set(item.command, btn);
    }
  }

  /**
   * Actualiza la tarjeta de Coach en vivo y resalta la tarjeta activa/confirmando/objetivo.
   */
  renderCoachFeedback(feedback, { targetCommand = null, detectedCommand = null, confirmingCommand = null, latchedCommand = null } = {}) {
    if (this.el.coachBox && feedback) {
      const toneClass = {
        success: "coach-success",
        confirming: "coach-confirming",
        warn: "coach-warn",
        guide: "coach-guide",
        neutral: "coach-neutral",
      }[feedback.tone] || "coach-neutral";
      this.el.coachBox.className = `coach-box ${toneClass} mb-2`;
    }
    if (this.el.lblCoachTitle && feedback) {
      this.el.lblCoachTitle.textContent = feedback.title;
    }
    if (this.el.lblCoachHint && feedback) {
      this.el.lblCoachHint.textContent = feedback.hint;
    }
    if (this.el.btnCoachClear) {
      this.el.btnCoachClear.classList.toggle("d-none", !targetCommand);
    }

    if (this.coachTileMap) {
      for (const [cmd, tile] of this.coachTileMap.entries()) {
        tile.classList.toggle("is-target", cmd === targetCommand);
        tile.classList.toggle("is-confirming", cmd === confirmingCommand);
        tile.classList.toggle("is-matched", cmd === latchedCommand || (cmd === detectedCommand && !confirmingCommand));
      }
    }
  }
}
