/**
 * @file app.js
 * Orquestador principal del Laboratorio de Visión por Computadora para IoT.
 *
 * Conecta los módulos independientes sin mezclar lógica geométrica con DOM o red:
 * config.js -> camera.js -> hand-tracker.js -> gesture-engine.js ->
 * command-controller.js -> api-client.js + ws-client.js -> ui.js.
 */

import {
  GESTURE_DEFAULTS,
  SAFETY_DEFAULTS,
  loadRuntimeConfig,
  saveRuntimeConfig,
  deriveWsBaseFromHttp,
} from "./config.js";
import { CameraManager } from "./camera.js";
import { HandTracker } from "./hand-tracker.js";
import { GestureEngine, GESTURE_COACH_GUIDE, getCoachFeedback } from "./gesture-engine.js";
import { CommandController } from "./command-controller.js";
import { ApiClient } from "./api-client.js";
import { WsClient } from "./ws-client.js";
import { UiController } from "./ui.js";

class CvLabApp {
  constructor() {
    this.runtimeConfig = loadRuntimeConfig();
    this.ui = new UiController();
    this.camera = new CameraManager(this.ui.el.video);
    this.tracker = new HandTracker({
      canvasElement: this.ui.el.canvas,
      mirroredDisplay: GESTURE_DEFAULTS.mirroredInput,
      maxFps: SAFETY_DEFAULTS.MAX_INFERENCE_FPS,
    });
    this.gestureEngine = new GestureEngine({
      mirroredInput: GESTURE_DEFAULTS.mirroredInput,
    });

    this.apiClient = new ApiClient(this.runtimeConfig);

    this.controller = new CommandController({
      sendRemoteCommand: (cmd) => this.apiClient.sendMovement(cmd),
      onStateChange: (snap) => this.ui.renderControllerSnapshot(snap),
      onLog: (level, msg) => this.ui.log(level, msg),
    });

    this.wsClient = new WsClient({
      runtimeConfig: this.runtimeConfig,
      getAuthToken: () => this.apiClient.getAuthToken(),
      onStatusChange: ({ status, detail }) => {
        this.ui.updateWsIndicator(status, detail);
        this.controller.setChannelHealth({ wsAvailable: status === "online" });
      },
      onEvent: (payload) => this.handleWsEvent(payload),
      onError: (reason) => {
        this.controller.setChannelHealth({ wsAvailable: false });
        if (this.controller.mode === "REMOTE" && this.controller.armed) {
          this.controller.failSafeDisarm(reason, {
            tryRemoteStop: this.controller.apiAvailable,
            markError: true,
          });
        }
      },
      onLog: (level, msg) => this.ui.log(level, msg),
    });

    this.rafId = null;
    this.healthTimer = null;
    this.lastRawHands = [];
    this.lastEvalResult = null;
    this.practiceTargetCommand = null;
    this.fpsSamples = [];
    this.lastFpsUiUpdate = 0;
  }

  refreshCoachUi(evalResult = this.lastEvalResult, snap = this.controller.getSnapshot()) {
    const fb = getCoachFeedback(
      evalResult,
      this.practiceTargetCommand,
      this.gestureEngine.getThresholds(),
      snap
    );
    this.ui.renderCoachFeedback(fb, {
      targetCommand: this.practiceTargetCommand,
      detectedCommand: evalResult?.command || null,
      confirmingCommand: snap?.confirmProgress?.active ? snap.confirmProgress.command : null,
      latchedCommand: snap?.ultimoComandoEnviado || null,
    });
  }

  async init() {
    this.ui.setRuntimeFields(this.runtimeConfig);
    this.ui.updateAuthUser(this.apiClient.getAuthUser());
    this.ui.updateCalibrationStatus(this.gestureEngine.getCalibration());
    this.ui.renderControllerSnapshot(this.controller.getSnapshot());
    this.ui.setCameraRunning(false);
    this.ui.setMediaPipeStatus("Sin cargar (se inicializa al iniciar cámara)");
    this.ui.initCoachGrid(GESTURE_COACH_GUIDE, (cmd) => {
      this.practiceTargetCommand = this.practiceTargetCommand === cmd ? null : cmd;
      this.refreshCoachUi();
    });
    this.refreshCoachUi(null, this.controller.getSnapshot());

    this.bindEvents();
    this.bindLifecycleSafetyHooks();

    this.ui.log(
      "info",
      "Laboratorio CV iniciado en MODO SIMULACIÓN LOCAL y DESARMADO. Sin grabación ni transmisión de video."
    );

    // Verificar salud real de API/RDS y abrir sesión WSS
    await this.checkHealthAndCatalog();
    this.wsClient.connect();

    this.healthTimer = window.setInterval(
      () => this.checkHealthAndCatalog({ silent: true }),
      SAFETY_DEFAULTS.HEALTH_POLL_INTERVAL_MS
    );
  }

  bindEvents() {
    // Cámara
    this.ui.el.btnStartCamera?.addEventListener("click", () => this.startCameraAndVision());
    this.ui.el.btnStopCamera?.addEventListener("click", () => this.stopCameraAndVision("Cierre manual de cámara"));

    // Calibración
    this.ui.el.btnCalibrate?.addEventListener("click", () => this.calibrateCurrentHand());
    this.ui.el.btnResetCal?.addEventListener("click", () => {
      const cal = this.gestureEngine.resetCalibration();
      this.ui.updateCalibrationStatus(cal);
      this.ui.log("info", "Calibración restablecida a valores neutros predeterminados.");
    });

    // Modos LOCAL / REMOTO y Armado
    this.ui.el.btnModeLocal?.addEventListener("click", () => {
      this.controller.setMode("LOCAL");
    });
    this.ui.el.btnModeRemote?.addEventListener("click", () => {
      this.controller.setMode("REMOTE");
    });
    this.ui.el.btnToggleArm?.addEventListener("click", () => {
      this.controller.setArmed(!this.controller.armed);
    });

    // Botón DETENER prioritario
    this.ui.el.btnPriorityStop?.addEventListener("click", () => {
      this.controller.requestPriorityStop("Botón DETENER prioritario (UI)");
    });

    // Atajos de teclado accesibles (ignora cuando el foco está en un input)
    window.addEventListener("keydown", (e) => {
      const tag = String(e.target?.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.code === "Space" || e.code === "Escape") {
        e.preventDefault();
        this.controller.requestPriorityStop(`Atajo de teclado (${e.code})`);
      } else if (e.key === "c" || e.key === "C") {
        if (this.camera.isRunning()) {
          this.calibrateCurrentHand();
        }
      }
    });

    // Salud y reconexión
    this.ui.el.btnRefreshHealth?.addEventListener("click", () => this.checkHealthAndCatalog());
    this.ui.el.btnReconnectWs?.addEventListener("click", () => {
      this.ui.log("info", "Solicitando reconexión manual de sesión WSS...");
      this.wsClient.resetAndReconnect();
    });

    // Configuración runtime de endpoints HTTPS/WSS (sin secretos)
    this.ui.el.formEndpoints?.addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const apiUrl = this.ui.el.inputApiUrl?.value?.trim();
        const wsUrl = this.ui.el.inputWsUrl?.value?.trim() || deriveWsBaseFromHttp(apiUrl);
        const vehicleId = Number(this.ui.el.inputVehicleId?.value || 1);
        const saved = saveRuntimeConfig({ apiBaseUrl: apiUrl, wsBaseUrl: wsUrl, vehicleId });
        this.runtimeConfig = saved;
        this.apiClient.updateRuntimeConfig(saved);
        this.wsClient.updateRuntimeConfig(saved);
        this.ui.setRuntimeFields(saved);
        this.ui.setEndpointsMessage("Contratos actualizados (HTTPS/WSS válidos). Reconectando...");
        this.ui.log("info", `Endpoints actualizados: ${saved.API_BASE_URL} | Vehículo #${saved.VEHICLE_ID}`);
        this.controller.failSafeDisarm("Cambio de configuración de endpoints", { tryRemoteStop: false });
        await this.checkHealthAndCatalog();
        this.wsClient.resetAndReconnect();
      } catch (err) {
        this.ui.setEndpointsMessage(err.message || "Error de validación de URL.", true);
      }
    });

    // Login real sin contraseñas embebidas
    this.ui.el.formLogin?.addEventListener("submit", async (e) => {
      e.preventDefault();
      this.ui.showLoginError("");
      const email = this.ui.el.inputLoginEmail?.value?.trim() || "";
      const password = this.ui.el.inputLoginPassword?.value || "";
      if (this.ui.el.btnLoginSubmit) this.ui.el.btnLoginSubmit.disabled = true;
      try {
        const authData = await this.apiClient.login(email, password);
        if (this.ui.el.inputLoginPassword) this.ui.el.inputLoginPassword.value = "";
        this.ui.updateAuthUser(authData);
        this.ui.log("success", `Sesión iniciada: ${authData.nombre_completo || authData.email} (${authData.rol}).`);
        this.wsClient.resetAndReconnect();
        const modalEl = document.getElementById("modal-cv-auth");
        if (modalEl && window.bootstrap?.Modal) {
          window.bootstrap.Modal.getInstance(modalEl)?.hide();
        }
      } catch (err) {
        this.ui.showLoginError(err.message || "No se pudo autenticar contra el backend.");
        this.ui.log("error", `Fallo de autenticación: ${err.message}`);
      } finally {
        if (this.ui.el.btnLoginSubmit) this.ui.el.btnLoginSubmit.disabled = false;
      }
    });

    this.ui.el.btnGuestAccess?.addEventListener("click", async () => {
      this.ui.showLoginError("");
      if (this.ui.el.btnGuestAccess) this.ui.el.btnGuestAccess.disabled = true;
      try {
        const res = await this.apiClient.requestGuestSession();
        this.ui.updateAuthUser(res.user);
        this.ui.log("success", "Sesión temporal de Invitado (5 min) activada desde el backend.");
        this.wsClient.resetAndReconnect();
        const modalEl = document.getElementById("modal-cv-auth");
        if (modalEl && window.bootstrap?.Modal) {
          window.bootstrap.Modal.getInstance(modalEl)?.hide();
        }
      } catch (err) {
        this.ui.showLoginError(err.message || "No se pudo obtener sesión de invitado.");
        this.ui.log("error", `Error sesión invitado: ${err.message}`);
      } finally {
        if (this.ui.el.btnGuestAccess) this.ui.el.btnGuestAccess.disabled = false;
      }
    });

    this.ui.el.btnLogout?.addEventListener("click", async () => {
      this.controller.failSafeDisarm("Cierre de sesión", { tryRemoteStop: true });
      try {
        await this.apiClient.logout();
      } catch {
        // Sesión local ya limpia
      }
      this.ui.updateAuthUser(null);
      this.ui.log("info", "Sesión cerrada y token eliminado de sessionStorage.");
      this.wsClient.resetAndReconnect();
    });

    // Umbrales y temporizadores ajustables
    this.ui.el.rangeStableMs?.addEventListener("input", (e) => {
      const val = Number(e.target.value);
      if (this.ui.el.valStableMs) this.ui.el.valStableMs.textContent = `${val} ms`;
      this.controller.setTimings({ stableConfirmMs: val });
    });

    this.ui.el.rangeLossMs?.addEventListener("input", (e) => {
      const val = Number(e.target.value);
      if (this.ui.el.valLossMs) this.ui.el.valLossMs.textContent = `${val} ms`;
      this.controller.setTimings({ lossTimeoutMs: val });
    });

    this.ui.el.chkLatchMode?.addEventListener("change", (e) => {
      this.controller.setLatchMode(Boolean(e.target.checked));
    });

    this.ui.el.rangeTiltDeg?.addEventListener("input", (e) => {
      const val = Number(e.target.value);
      if (this.ui.el.valTiltDeg) this.ui.el.valTiltDeg.textContent = `±${val}°`;
      this.gestureEngine.updateThresholds({
        tiltEnterDeg: val,
        tiltExitDeg: Math.max(8, val - 7),
      });
    });

    this.ui.el.rangePinchRatio?.addEventListener("input", (e) => {
      const val = Number(e.target.value);
      if (this.ui.el.valPinchRatio) this.ui.el.valPinchRatio.textContent = val.toFixed(2);
      this.gestureEngine.updateThresholds({
        pinchEnterRatio: val,
        pinchExitRatio: Number((val + 0.1).toFixed(2)),
      });
    });

    // Consola
    this.ui.el.btnClearConsole?.addEventListener("click", () => this.ui.clearConsole());
    this.ui.el.btnCoachClear?.addEventListener("click", () => {
      this.practiceTargetCommand = null;
      this.refreshCoachUi();
    });

    // Simulador funcional rápido (permite probar máquina de estados, conflicto, pérdida y envío REST/WSS sin cámara)
    this.ui.el.simButtons?.forEach((btn) => {
      btn.addEventListener("click", () => {
        const gestureKey = btn.getAttribute("data-sim-gesture");
        this.runSimulatedGestureAction(gestureKey);
      });
    });
  }

  bindLifecycleSafetyHooks() {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        this.controller.failSafeDisarm("Pestaña oculta (visibilitychange)", { tryRemoteStop: true });
      }
    });

    window.addEventListener("pagehide", () => {
      this.stopCameraAndVision("Salida de página (pagehide)");
      this.wsClient.disconnect();
    });

    window.addEventListener("beforeunload", () => {
      this.camera.stop();
      this.tracker.close();
      this.wsClient.disconnect();
    });
  }

  async checkHealthAndCatalog({ silent = false } = {}) {
    if (!silent) {
      this.ui.updateApiIndicator("checking");
    }
    const health = await this.apiClient.checkHealth();
    this.ui.updateApiIndicator(health.apiStatus, health.errorDetail || "");
    this.ui.updateRdsIndicator(health.rdsStatus);
    this.controller.setChannelHealth({ apiAvailable: health.apiStatus === "online" });

    if (health.apiStatus === "online") {
      try {
        const catalog = await this.apiClient.fetchCatalog();
        this.controller.setCatalog(catalog);
        if (!silent) {
          this.ui.log(
            "success",
            `API en línea y catálogo RDS validado (${catalog.length} comandos). RDS: ${health.rdsStatus}.`
          );
        }
      } catch (err) {
        if (!silent) {
          this.ui.log("warn", `API en línea pero falló validación de catálogo: ${err.message}`);
        }
      }
    } else if (!silent) {
      this.ui.log(
        "warn",
        `API no disponible (${health.errorDetail || "sin respuesta"}). Modo remoto bloqueado; usa simulación local.`
      );
    }
  }

  handleWsEvent(payload) {
    const evento = String(payload.evento || "").toUpperCase();
    if (evento === "CONEXION_ESTABLECIDA") {
      this.ui.log(
        "info",
        `WSS CONEXION_ESTABLECIDA (estado informativo histórico: ${payload.estado?.comando || "N/D"} — ignorado para actuación).`
      );
      this.controller.recordWsEvent(payload);
      return;
    }

    if (evento === "ERROR_RBAC") {
      this.ui.log("error", `WSS ERROR_RBAC: ${payload.mensaje || "Acción no autorizada"}`);
      this.controller.failSafeDisarm("Rechazo RBAC por WSS", { tryRemoteStop: false });
      return;
    }

    this.controller.recordWsEvent(payload);
    const cmd = payload.comando || payload.estado?.comando || evento;
    this.ui.log(
      "info",
      `[WSS RX] ${evento} · comando=${cmd} · id=${payload.id_comando ?? payload.estado?.id_comando ?? "--"} · origen=${payload.origen || "--"} (evento de red, no confirma movimiento físico)`
    );
  }

  async startCameraAndVision() {
    if (this.camera.isRunning()) return;
    if (this.ui.el.btnStartCamera) this.ui.el.btnStartCamera.disabled = true;

    try {
      this.ui.log("info", "Solicitando permiso explícito de cámara local...");
      const dims = await this.camera.start();
      this.tracker.syncCanvasSize(this.ui.el.video);
      this.ui.setCameraRunning(true, `Cámara activa (${dims.width}×${dims.height} · solo procesamiento local)`);
      this.ui.log("success", `Cámara local iniciada (${dims.width}×${dims.height}).`);

      await this.tracker.init((statusText) => {
        this.ui.setMediaPipeStatus(statusText);
      });
      this.ui.log("success", `MediaPipe HandLandmarker listo (${this.tracker.delegateUsed}).`);

      this.startInferenceLoop();
    } catch (err) {
      this.camera.stop();
      this.ui.setCameraRunning(false, "Error al iniciar cámara/CV");
      this.ui.log("error", err?.message || "No se pudo iniciar cámara o MediaPipe.");
    }
  }

  stopCameraAndVision(reason = "Cierre de cámara") {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.camera.stop();
    this.tracker.clearCanvas();
    this.lastRawHands = [];
    this.fpsSamples = [];
    this.ui.setFps(0);
    this.ui.setCameraRunning(false, "Cámara cerrada (tracks liberados)");
    this.controller.failSafeDisarm(reason, { tryRemoteStop: true });
    this.ui.log("info", `Cámara cerrada y tracks liberados (${reason}).`);
  }

  startInferenceLoop() {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
    }

    const step = (nowMs) => {
      if (!this.camera.isRunning()) {
        this.rafId = null;
        return;
      }

      if (this.camera.hasNewFrame()) {
        this.tracker.syncCanvasSize(this.ui.el.video);
        try {
          const detection = this.tracker.detect(this.ui.el.video, nowMs);
          if (detection) {
            this.lastRawHands = detection.hands;
            const evalResult = this.gestureEngine.evaluate(detection.hands);
            this.lastEvalResult = evalResult;
            this.ui.renderVisionEvaluation(evalResult);
            this.controller.processFrame(evalResult, nowMs);
            const snap = this.controller.getSnapshot();
            this.tracker.renderOverlay(
              evalResult,
              this.gestureEngine.getCalibration(),
              this.gestureEngine.getThresholds(),
              snap
            );
            this.ui.renderLatchAndConfirmBar(snap);
            this.refreshCoachUi(evalResult, snap);

            // Cálculo ligero de FPS reales de inferencia
            this.fpsSamples.push(nowMs);
            while (this.fpsSamples.length > 0 && nowMs - this.fpsSamples[0] > 1000) {
              this.fpsSamples.shift();
            }
            if (nowMs - this.lastFpsUiUpdate >= 350) {
              this.lastFpsUiUpdate = nowMs;
              this.ui.setFps(this.fpsSamples.length);
            }
          }
        } catch (err) {
          this.ui.log("error", `Error de inferencia CV: ${err?.message || err}`);
          this.stopCameraAndVision("Error de inferencia CV");
          return;
        }
      }

      this.rafId = window.requestAnimationFrame(step);
    };

    this.rafId = window.requestAnimationFrame(step);
  }

  calibrateCurrentHand() {
    const result = this.gestureEngine.calibrateFromHands(this.lastRawHands);
    if (!result.ok) {
      this.ui.log("warn", result.reason);
      return;
    }
    this.ui.updateCalibrationStatus(result.calibration);
    this.ui.log(
      "success",
      `Calibración completada (mano ${result.sourceHand}): ángulo neutro ${result.calibration.neutralAngleDeg.toFixed(1)}°, centro (${result.calibration.neutralCenter.x.toFixed(2)}, ${result.calibration.neutralCenter.y.toFixed(2)}).`
    );
  }

  /**
   * Simulador funcional determinista (para probar la FSM, confirmación 250 ms, pérdida 200 ms,
   * conflicto y REST/WSS sin depender de cámara física).
   */
  runSimulatedGestureAction(gestureKey) {
    const t0 = performance.now();
    if (gestureKey === "SIM_WS_DROP") {
      this.ui.log("warn", "[PRUEBA D] Simulando desconexión WSS para verificar desarme y cero reenvío...");
      this.controller.failSafeDisarm("Prueba D: desconexión WSS simulada", {
        tryRemoteStop: this.controller.apiAvailable,
        markError: true,
      });
      return;
    }

    if (gestureKey === "SIM_HTTP_ERR") {
      this.ui.log("error", "[PRUEBA D] Simulando error HTTP 503 para verificar estado ERROR y rearme manual...");
      this.controller.failSafeDisarm("Prueba D: error HTTP 503 simulado (sin red)", {
        tryRemoteStop: false,
        markError: true,
      });
      return;
    }

    if (gestureKey === "CONFLICT") {
      const fakeConflict = {
        command: "DETENER",
        status: "CONFLICT",
        priorityImmediate: true,
        gestureLabel: "Conflicto simulado: ADELANTE + SUBIR_BRAZO",
        heuristicScore: 0.95,
        reason: "Prueba de conflicto simultáneo (izq. + der.) → STOP rápido",
        hands: { LEFT: null, RIGHT: null },
      };
      this.ui.renderVisionEvaluation(fakeConflict);
      this.controller.processFrame(fakeConflict, t0);
      this.controller.processFrame(fakeConflict, t0 + this.controller.stopConfirmMs + 15);
      this.ui.renderLatchAndConfirmBar(this.controller.getSnapshot());
      return;
    }

    if (gestureKey === "LOSS") {
      const noHands = {
        command: null,
        status: "NO_HANDS",
        priorityImmediate: false,
        gestureLabel: "Pérdida simulada de seguimiento",
        heuristicScore: 0,
        reason: "Simulación de pérdida de manos > 200 ms",
        hands: { LEFT: null, RIGHT: null },
      };
      this.ui.renderVisionEvaluation(noHands);
      this.controller.processFrame(noHands, t0);
      const res = this.controller.processFrame(noHands, t0 + this.controller.lossTimeoutMs + 20);
      if (res.action === "LATCH_RETAINED") {
        this.ui.log(
          "info",
          `[RETENCIÓN ACTIVA] Sin manos: se mantiene "${res.command}" sin enviar DETENER automático.`
        );
      }
      this.ui.renderLatchAndConfirmBar(this.controller.getSnapshot());
      return;
    }

    if (gestureKey === "DETENER") {
      const fist = {
        command: "DETENER",
        status: "PRIORITY_STOP",
        priorityImmediate: true,
        gestureLabel: "Puño cerrado simulado (STOP 120 ms)",
        heuristicScore: 0.99,
        reason: "Puño cerrado (paro rápido 120 ms)",
        hands: { LEFT: null, RIGHT: null },
      };
      this.ui.renderVisionEvaluation(fist);
      this.controller.processFrame(fist, t0);
      this.controller.processFrame(fist, t0 + this.controller.stopConfirmMs + 15);
      this.ui.renderLatchAndConfirmBar(this.controller.getSnapshot());
      return;
    }

    const activeEval = {
      command: gestureKey,
      status: "ACTIVE",
      priorityImmediate: false,
      gestureLabel: `Gesto simulado (${gestureKey})`,
      heuristicScore: 0.91,
      reason: `Simulación funcional de ${gestureKey}`,
      hands: { LEFT: null, RIGHT: null },
    };
    this.lastEvalResult = activeEval;
    this.ui.renderVisionEvaluation(activeEval);
    // Simular estabilidad completa >= stableConfirmMs (450 ms predeterminado)
    this.controller.processFrame(activeEval, t0);
    this.controller.processFrame(activeEval, t0 + this.controller.stableConfirmMs + 15);
    const snap = this.controller.getSnapshot();
    this.ui.renderLatchAndConfirmBar(snap);
    this.refreshCoachUi(activeEval, snap);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const app = new CvLabApp();
  app.init();
});
