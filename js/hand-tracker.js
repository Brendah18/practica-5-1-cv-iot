/**
 * @file hand-tracker.js
 * Integración asíncrona con MediaPipe Tasks Vision (HandLandmarker en modo VIDEO, numHands: 2)
 * y renderizado sincronizado en Canvas (21 puntos, conexiones, vector 0->9, pinza 4<->8, zona muerta).
 *
 * CARACTERÍSTICAS:
 * - Versiones compatibles fijadas de bundle ESM, WASM y modelo float16/1 (config.js).
 * - Respaldo automático GPU -> CPU si el navegador no soporta delegado WebGL.
 * - Tiempo monotónico estricto para `detectForVideo` + limitador de FPS para no bloquear la UI.
 * - Ajuste automático de resolución de Canvas al video real y coordenadas en espejo sin invertir lateralidad.
 */

import { MEDIAPIPE_CONFIG, SAFETY_DEFAULTS } from "./config.js";
import { HAND_CONNECTIONS } from "./gesture-engine.js";

export class HandTracker {
  constructor({ canvasElement, mirroredDisplay = true, maxFps = SAFETY_DEFAULTS.MAX_INFERENCE_FPS } = {}) {
    this.canvas = canvasElement;
    this.ctx = canvasElement ? canvasElement.getContext("2d") : null;
    this.mirroredDisplay = Boolean(mirroredDisplay);
    this.maxFps = maxFps;
    this.minFrameIntervalMs = Math.round(1000 / Math.max(5, maxFps));

    this.handLandmarker = null;
    this.delegateUsed = null;
    this.initialized = false;
    this.initializing = false;
    this.lastTimestampMs = -1;
    this.lastInferenceAtMs = 0;
  }

  /**
   * Carga de forma asíncrona el runtime WASM y el modelo fijado de MediaPipe Hand Landmarker.
   */
  async init(onStatus = () => {}) {
    if (this.initialized && this.handLandmarker) {
      return { ok: true, delegate: this.delegateUsed };
    }
    if (this.initializing) {
      throw new Error("HandLandmarker ya se encuentra inicializando.");
    }

    this.initializing = true;
    try {
      onStatus("Cargando módulo MediaPipe Tasks Vision " + MEDIAPIPE_CONFIG.VERSION + "...");
      const visionModule = await import(MEDIAPIPE_CONFIG.VISION_BUNDLE_URL);
      const { FilesetResolver, HandLandmarker } = visionModule;

      if (!FilesetResolver || !HandLandmarker) {
        throw new Error("El bundle MediaPipe no expuso FilesetResolver o HandLandmarker.");
      }

      onStatus("Inicializando runtime WASM fijado...");
      const fileset = await FilesetResolver.forVisionTasks(MEDIAPIPE_CONFIG.WASM_BASE_URL);

      const createWithDelegate = async (delegate) =>
        HandLandmarker.createFromOptions(fileset, {
          baseOptions: {
            modelAssetPath: MEDIAPIPE_CONFIG.HAND_LANDMARKER_MODEL_URL,
            delegate,
          },
          runningMode: "VIDEO",
          numHands: MEDIAPIPE_CONFIG.NUM_HANDS,
          minHandDetectionConfidence: MEDIAPIPE_CONFIG.MIN_HAND_DETECTION_CONFIDENCE,
          minHandPresenceConfidence: MEDIAPIPE_CONFIG.MIN_HAND_PRESENCE_CONFIDENCE,
          minTrackingConfidence: MEDIAPIPE_CONFIG.MIN_TRACKING_CONFIDENCE,
        });

      try {
        onStatus("Descargando modelo hand_landmarker.task (GPU)...");
        this.handLandmarker = await createWithDelegate("GPU");
        this.delegateUsed = "GPU";
      } catch {
        onStatus("GPU no disponible; activando respaldo CPU...");
        this.handLandmarker = await createWithDelegate("CPU");
        this.delegateUsed = "CPU";
      }

      this.initialized = true;
      this.lastTimestampMs = -1;
      onStatus(`MediaPipe listo (${this.delegateUsed} · v${MEDIAPIPE_CONFIG.VERSION})`);
      return { ok: true, delegate: this.delegateUsed };
    } finally {
      this.initializing = false;
    }
  }

  /**
   * Ajusta la resolución interna del Canvas a las dimensiones nativas del video.
   */
  syncCanvasSize(videoElement) {
    if (!this.canvas || !videoElement) return;
    const vw = videoElement.videoWidth || 0;
    const vh = videoElement.videoHeight || 0;
    if (vw > 0 && vh > 0 && (this.canvas.width !== vw || this.canvas.height !== vh)) {
      this.canvas.width = vw;
      this.canvas.height = vh;
    }
  }

  /**
   * Ejecuta `detectForVideo` respetando limitador de FPS y tiempo estrictamente monotónico.
   * Devuelve `null` si el frame se omitió por límite de FPS.
   */
  detect(videoElement, nowMs = performance.now()) {
    if (!this.initialized || !this.handLandmarker || !videoElement) {
      return null;
    }

    if (nowMs - this.lastInferenceAtMs < this.minFrameIntervalMs) {
      return null;
    }
    this.lastInferenceAtMs = nowMs;

    // Garantía de marca de tiempo estrictamente creciente exigida por MediaPipe VIDEO mode
    let monotonicTs = Math.floor(nowMs);
    if (monotonicTs <= this.lastTimestampMs) {
      monotonicTs = this.lastTimestampMs + 1;
    }
    this.lastTimestampMs = monotonicTs;

    const result = this.handLandmarker.detectForVideo(videoElement, monotonicTs);
    const hands = [];

    if (result && Array.isArray(result.landmarks)) {
      for (let i = 0; i < result.landmarks.length; i++) {
        const lm = result.landmarks[i];
        const handednessEntry = result.handednesses?.[i]?.[0];
        hands.push({
          landmarks: lm,
          handedness: handednessEntry?.categoryName || "Unknown",
          handednessScore: Number.isFinite(handednessEntry?.score) ? handednessEntry.score : null,
        });
      }
    }

    return {
      timestampMs: monotonicTs,
      hands,
    };
  }

  clearCanvas() {
    if (!this.canvas || !this.ctx) return;
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  /**
   * Dibuja en el Canvas los 21 puntos por mano, conexiones, vector 0->9, distancia 4<->8,
   * etiqueta de lateralidad física (IZQUIERDA/DERECHA) y zona muerta calibrada.
   * Nota: `evalResult.hands` ya viene en coordenadas visuales del usuario (espejo aplicado en GestureEngine).
   */
  renderOverlay(evalResult, calibration, thresholds, controllerSnap = null) {
    if (!this.canvas || !this.ctx) return;
    const ctx = this.ctx;
    const w = this.canvas.width;
    const h = this.canvas.height;
    ctx.clearRect(0, 0, w, h);

    if (w === 0 || h === 0) return;

    // 1. Dibujar guía visual direccional de zona muerta para mano izquierda (▲ ADELANTE / ▼ ATRÁS / ◀ IZQ / ▶ DER)
    if (calibration) {
      const cx = calibration.neutralCenter.x * w;
      const cy = calibration.neutralCenter.y * h;
      const ry = Math.max(30, (thresholds?.verticalEnterNorm ?? 0.12) * h);

      ctx.save();
      ctx.strokeStyle = calibration.calibrated ? "rgba(16, 185, 129, 0.72)" : "rgba(168, 85, 247, 0.55)";
      ctx.fillStyle = calibration.calibrated ? "rgba(16, 185, 129, 0.1)" : "rgba(168, 85, 247, 0.08)";
      ctx.lineWidth = 2.2;
      ctx.setLineDash([6, 5]);
      ctx.beginPath();
      ctx.arc(cx, cy, ry, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Cruz central calibrada
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(cx - 8, cy);
      ctx.lineTo(cx + 8, cy);
      ctx.moveTo(cx, cy - 8);
      ctx.lineTo(cx, cy + 8);
      ctx.stroke();

      // Etiquetas direccionales alrededor del círculo para saber exactamente dónde poner la mano izquierda
      ctx.font = "800 11px Nunito, system-ui, sans-serif";
      ctx.textAlign = "center";
      const drawDirBadge = (txt, bx, by, active) => {
        const tw = ctx.measureText(txt).width + 12;
        ctx.fillStyle = active ? "rgba(16, 185, 129, 0.92)" : "rgba(28, 12, 52, 0.74)";
        roundRect(ctx, bx - tw / 2, by - 10, tw, 18, 9);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.fillText(txt, bx, by + 3);
      };

      const leftCmd = evalResult?.hands?.LEFT?.command;
      drawDirBadge("▲ 01 ADELANTE", cx, Math.max(24, cy - ry - 14), leftCmd === "ADELANTE");
      drawDirBadge("▼ 02 ATRÁS", cx, Math.min(h - 16, cy + ry + 18), leftCmd === "ATRAS");
      drawDirBadge("◀ 03 IZQ", Math.max(44, cx - ry - 38), cy, leftCmd === "GIRAR_IZQUIERDA");
      drawDirBadge("04 DER ▶", Math.min(w - 44, cx + ry + 38), cy, leftCmd === "GIRAR_DERECHA");

      ctx.textAlign = "left";
      ctx.restore();
    }

    // 1B. Píldora HUD superior en vivo sobre el video (confirmando / retenido / movimiento rápido)
    if (controllerSnap) {
      const prog = controllerSnap.confirmProgress;
      const latched = controllerSnap.ultimoComandoEnviado;
      let hudText = "";
      let hudBg = "rgba(38, 16, 66, 0.84)";
      let hudBorder = "#f472b6";

      if (controllerSnap.movingTooFast) {
        hudText = "✋ Quieta un instante (movimiento rápido ignorado)";
        hudBg = "rgba(146, 64, 14, 0.88)";
        hudBorder = "#fbbf24";
      } else if (prog?.active && prog.command) {
        hudText = prog.isStop
          ? `🛑 Confirmando STOP: DETENER (${prog.percent}%)`
          : `✨ Confirmando: ${prog.label || prog.command} (${prog.percent}%)`;
        hudBg = prog.isStop ? "rgba(190, 18, 60, 0.9)" : "rgba(126, 34, 206, 0.88)";
        hudBorder = prog.isStop ? "#fda4af" : "#f9a8d4";
      } else if (latched && latched !== "DETENER") {
        hudText = `✅ ACTIVO (RETENIDO): ${latched}`;
        hudBg = "rgba(6, 95, 70, 0.88)";
        hudBorder = "#6ee7b7";
      } else if (latched === "DETENER") {
        hudText = "🛑 DETENIDO (13 · DETENER)";
        hudBg = "rgba(159, 18, 57, 0.85)";
        hudBorder = "#fda4af";
      }

      if (hudText) {
        ctx.save();
        ctx.font = "800 13px Nunito, system-ui, sans-serif";
        const tw = ctx.measureText(hudText).width + 26;
        const hx = Math.max(10, (w - tw) / 2);
        const hy = 12;
        ctx.fillStyle = hudBg;
        roundRect(ctx, hx, hy, tw, 28, 14);
        ctx.fill();
        ctx.lineWidth = 1.8;
        ctx.strokeStyle = hudBorder;
        ctx.stroke();
        ctx.fillStyle = "#ffffff";
        ctx.textAlign = "center";
        ctx.fillText(hudText, hx + tw / 2, hy + 19);
        ctx.restore();
      }
    }

    if (!evalResult?.hands) return;

    const entries = [
      { side: "LEFT", data: evalResult.hands.LEFT, color: "#7dd3fc", accent: "#a855f7", label: "★ IZQUIERDA (Dirección)" },
      { side: "RIGHT", data: evalResult.hands.RIGHT, color: "#f9a8d4", accent: "#ec4899", label: "✿ DERECHA (Mecanismos)" },
    ];

    for (const item of entries) {
      const hand = item.data;
      if (!hand || !Array.isArray(hand.landmarks)) continue;
      const lm = hand.landmarks;

      ctx.save();

      // 2. Conexiones anatómicas de la mano con brillo pastel suave
      ctx.shadowColor = item.accent;
      ctx.shadowBlur = 8;
      ctx.strokeStyle = item.color;
      ctx.lineWidth = 3.2;
      ctx.lineCap = "round";
      for (const [a, b] of HAND_CONNECTIONS) {
        ctx.beginPath();
        ctx.moveTo(lm[a].x * w, lm[a].y * h);
        ctx.lineTo(lm[b].x * w, lm[b].y * h);
        ctx.stroke();
      }
      ctx.shadowBlur = 0;

      // 3. Vector destacado muñeca (0) -> MCP medio (9) en dorado brillante
      ctx.strokeStyle = "#fbbf24";
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(lm[0].x * w, lm[0].y * h);
      ctx.lineTo(lm[9].x * w, lm[9].y * h);
      ctx.stroke();

      // 4. Segmento pulgar (4) <-> índice (8) en menta pastel
      ctx.strokeStyle = "#34d399";
      ctx.lineWidth = 2.5;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(lm[4].x * w, lm[4].y * h);
      ctx.lineTo(lm[8].x * w, lm[8].y * h);
      ctx.stroke();
      ctx.setLineDash([]);

      // 5. Dibujar los 21 puntos clave (estrellitas de brillo en 0, 4, 8 y 9)
      for (let i = 0; i < lm.length; i++) {
        const px = lm[i].x * w;
        const py = lm[i].y * h;
        const isKey = i === 0 || i === 4 || i === 8 || i === 9;
        if (isKey) {
          drawSparkleStar(ctx, px, py, 8, 3.2, "#fef08a", item.accent);
        } else {
          ctx.beginPath();
          ctx.arc(px, py, 4.2, 0, Math.PI * 2);
          ctx.fillStyle = item.accent;
          ctx.fill();
          ctx.lineWidth = 1.8;
          ctx.strokeStyle = "#ffffff";
          ctx.stroke();
        }
      }

      // 6. Etiqueta legible sobre la muñeca (sin invertir texto ni confundir scores)
      const wx = clampCoord(lm[0].x * w - 95, 10, Math.max(10, w - 250));
      const wy = clampCoord(lm[0].y * h + 24, 24, Math.max(24, h - 18));
      const handPct =
        hand.handednessScore !== null && hand.handednessScore !== undefined
          ? `${Math.round(hand.handednessScore * 100)}%`
          : "N/D";
      const heurPct = `${Math.round((hand.heuristicScore ?? 0) * 100)}%`;
      const tagText = `${item.label} · Lat:${handPct} · Heur:${heurPct}`;

      ctx.font = "700 12px Nunito, system-ui, sans-serif";
      const textWidth = ctx.measureText(tagText).width;
      ctx.fillStyle = "rgba(24, 16, 48, 0.82)";
      roundRect(ctx, wx - 6, wy - 15, textWidth + 14, 22, 7);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.fillText(tagText, wx + 1, wy);

      ctx.restore();
    }
  }

  /**
   * Libera recursos WASM / GPU del detector HandLandmarker.
   */
  close() {
    this.clearCanvas();
    if (this.handLandmarker && typeof this.handLandmarker.close === "function") {
      try {
        this.handLandmarker.close();
      } catch {
        // Recurso ya liberado
      }
    }
    this.handLandmarker = null;
    this.initialized = false;
    this.lastTimestampMs = -1;
  }
}

function clampCoord(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawSparkleStar(ctx, cx, cy, outerR, innerR, fill, stroke) {
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const angle = (i * Math.PI) / 4 - Math.PI / 2;
    const x = cx + Math.cos(angle) * r;
    const y = cy + Math.sin(angle) * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = stroke;
  ctx.stroke();
}
