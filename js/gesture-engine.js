/**
 * @file gesture-engine.js
 * Motor puro de visión por computadora e interpretación geométrica de gestos (21 landmarks).
 *
 * REQUISITOS DE ARQUITECTURA:
 * - 100 % puro y determinista: CERO dependencias de DOM, Canvas, Fetch o WebSocket.
 * - Reutilizable directamente en la aplicación CONTROL sin duplicar lógica.
 * - Calcula vectores muñeca (0) -> MCP medio (9), ángulos articulares de dedos y
 *   distancia pulgar (4) <-> índice (8) normalizada por tamaño de palma.
 * - Soporta calibración de centro/ángulo/escala, zona muerta e histéresis.
 * - Separa estrictamente `handednessScore` (clasificación de lateralidad de MediaPipe)
 *   de `heuristicScore` (indicador heurístico geométrico del gesto).
 */

import { GESTURE_DEFAULTS } from "./config.js";

/**
 * Conexiones anatómicas estándar de MediaPipe Hand Landmarker (21 nodos).
 */
export const HAND_CONNECTIONS = Object.freeze([
  [0, 1], [1, 2], [2, 3], [3, 4],       // Pulgar
  [0, 5], [5, 6], [6, 7], [7, 8],       // Índice
  [5, 9], [9, 10], [10, 11], [11, 12],  // Medio
  [9, 13], [13, 14], [14, 15], [15, 16],// Anular
  [13, 17], [0, 17], [17, 18], [18, 19], [19, 20], // Meñique y palma
]);

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function distance2D(a, b) {
  const dx = (b.x ?? 0) - (a.x ?? 0);
  const dy = (b.y ?? 0) - (a.y ?? 0);
  return Math.hypot(dx, dy);
}

export function vector2D(from, to) {
  return {
    x: (to.x ?? 0) - (from.x ?? 0),
    y: (to.y ?? 0) - (from.y ?? 0),
  };
}

/**
 * Calcula el ángulo interior (en grados, 0..180) en el vértice `b` entre `b->a` y `b->c`.
 */
export function angleAtJointDeg(a, b, c) {
  const v1 = vector2D(b, a);
  const v2 = vector2D(b, c);
  const m1 = Math.hypot(v1.x, v1.y);
  const m2 = Math.hypot(v2.x, v2.y);
  if (m1 < 1e-6 || m2 < 1e-6) return 0;
  const cos = clamp((v1.x * v2.x + v1.y * v2.y) / (m1 * m2), -1, 1);
  return (Math.acos(cos) * 180) / Math.PI;
}

/**
 * Diferencia angular normalizada en grados dentro de [-180, 180].
 */
export function normalizeAngleDeltaDeg(angleDeg, refDeg) {
  let diff = (angleDeg - refDeg) % 360;
  if (diff > 180) diff -= 360;
  if (diff < -180) diff += 360;
  return diff;
}

/**
 * Valida que un arreglo tenga exactamente 21 landmarks con coordenadas finitas.
 */
export function isValidLandmarkSet(landmarks) {
  if (!Array.isArray(landmarks) || landmarks.length !== 21) return false;
  for (let i = 0; i < 21; i++) {
    const p = landmarks[i];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return false;
  }
  return true;
}

/**
 * Normaliza coordenadas al espacio visual del usuario (espejo horizontal cuando `mirroredInput = true`)
 * sin corromper la lateralidad física real de la mano.
 */
export function normalizeHandInput(rawHand, mirroredInput = true) {
  if (!rawHand || !isValidLandmarkSet(rawHand.landmarks)) return null;

  const landmarks = mirroredInput
    ? rawHand.landmarks.map((p) => ({
        x: 1 - p.x,
        y: p.y,
        z: Number.isFinite(p.z) ? p.z : 0,
      }))
    : rawHand.landmarks.map((p) => ({
        x: p.x,
        y: p.y,
        z: Number.isFinite(p.z) ? p.z : 0,
      }));

  // MediaPipe sobre frames crudos de cámara frontal etiqueta la mano izquierda física como "Right"
  // y la mano derecha física como "Left". Al operar en espejo (self-view) se corrige aquí de forma explícita.
  const rawLabel = String(rawHand.handedness || rawHand.categoryName || "").trim().toLowerCase();
  let physicalSide = "UNKNOWN";
  if (rawLabel === "left" || rawLabel === "izquierda") {
    physicalSide = mirroredInput ? "RIGHT" : "LEFT";
  } else if (rawLabel === "right" || rawLabel === "derecha") {
    physicalSide = mirroredInput ? "LEFT" : "RIGHT";
  }

  const handednessScore = Number.isFinite(rawHand.handednessScore)
    ? clamp(rawHand.handednessScore, 0, 1)
    : Number.isFinite(rawHand.score)
      ? clamp(rawHand.score, 0, 1)
      : null;

  return {
    physicalSide,
    handednessScore,
    landmarks,
  };
}

/**
 * Calcula métricas geométricas fundamentales para una mano de 21 landmarks:
 * - Vector muñeca (0) -> MCP medio (9) y su ángulo
 * - Tamaño de palma (dist(0, 9), con piso seguro)
 * - Ángulos articulares (PIP/DIP) y estado extendido/flexionado de cada dedo
 * - Distancia pulgar (4) <-> índice (8) normalizada por tamaño de palma
 */
export function extractHandMetrics(landmarks, thresholds = GESTURE_DEFAULTS) {
  const wrist = landmarks[0];
  const mcpIndex = landmarks[5];
  const mcpMiddle = landmarks[9];
  const mcpPinky = landmarks[17];

  const palmVec = vector2D(wrist, mcpMiddle);
  const palmLength = distance2D(wrist, mcpMiddle);
  const palmWidth = distance2D(mcpIndex, mcpPinky);
  const palmSize = Math.max(palmLength, distance2D(wrist, mcpIndex), 1e-4);
  const palmAngleDeg = (Math.atan2(palmVec.y, palmVec.x) * 180) / Math.PI;

  const evaluateFinger = (mcpIdx, pipIdx, dipIdx, tipIdx) => {
    const pipAngle = angleAtJointDeg(landmarks[mcpIdx], landmarks[pipIdx], landmarks[dipIdx]);
    const dipAngle = angleAtJointDeg(landmarks[pipIdx], landmarks[dipIdx], landmarks[tipIdx]);
    const distTipWrist = distance2D(wrist, landmarks[tipIdx]);
    const distPipWrist = distance2D(wrist, landmarks[pipIdx]);
    const extensionRatio = distTipWrist / Math.max(distPipWrist, 1e-4);

    const extended =
      pipAngle >= thresholds.fingerExtendedAngleDeg &&
      dipAngle >= thresholds.fingerExtendedAngleDeg - 12 &&
      extensionRatio > 1.08;

    const curled =
      pipAngle <= thresholds.fingerCurledAngleDeg ||
      extensionRatio < 0.98;

    return {
      pipAngle: Number(pipAngle.toFixed(1)),
      dipAngle: Number(dipAngle.toFixed(1)),
      extensionRatio: Number(extensionRatio.toFixed(3)),
      extended,
      curled,
    };
  };

  // Pulgar (1-2-3-4): ángulo en IP (3), orientación vertical y separación respecto al centro de palma (9)
  const thumbIpAngle = angleAtJointDeg(landmarks[2], landmarks[3], landmarks[4]);
  const thumbMcpAngle = angleAtJointDeg(landmarks[1], landmarks[2], landmarks[3]);
  const thumbToPalmNorm = distance2D(landmarks[4], mcpMiddle) / palmSize;
  const thumbToIndexMcpNorm = distance2D(landmarks[4], mcpIndex) / palmSize;
  const thumbVec = vector2D(landmarks[2], landmarks[4]);
  const thumbVerticalDelta = thumbVec.y / palmSize; // negativo = pulgar arriba, positivo = pulgar abajo
  const thumbExtended =
    thumbIpAngle >= thresholds.thumbExtendedAngleDeg &&
    (thumbMcpAngle >= thresholds.thumbExtendedAngleDeg - 25 || Math.abs(thumbVerticalDelta) >= 0.45) &&
    thumbToPalmNorm > 0.62 &&
    thumbToIndexMcpNorm > 0.42;
  const thumbCurled = !thumbExtended && (thumbToPalmNorm < 0.6 || thumbIpAngle < 135);

  const fingers = {
    thumb: {
      ipAngle: Number(thumbIpAngle.toFixed(1)),
      mcpAngle: Number(thumbMcpAngle.toFixed(1)),
      thumbToPalmNorm: Number(thumbToPalmNorm.toFixed(3)),
      verticalDelta: Number(thumbVerticalDelta.toFixed(3)),
      extended: thumbExtended,
      curled: thumbCurled,
    },
    index: evaluateFinger(5, 6, 7, 8),
    middle: evaluateFinger(9, 10, 11, 12),
    ring: evaluateFinger(13, 14, 15, 16),
    pinky: evaluateFinger(17, 18, 19, 20),
  };

  const pinchDistRaw = distance2D(landmarks[4], landmarks[8]);
  const pinchRatio = pinchDistRaw / palmSize;

  const fourFingerExtendedCount =
    Number(fingers.index.extended) +
    Number(fingers.middle.extended) +
    Number(fingers.ring.extended) +
    Number(fingers.pinky.extended);

  const fourFingerCurledCount =
    Number(fingers.index.curled) +
    Number(fingers.middle.curled) +
    Number(fingers.ring.curled) +
    Number(fingers.pinky.curled);

  const isFist =
    fourFingerCurledCount === 4 &&
    !fingers.thumb.extended &&
    fourFingerExtendedCount === 0;

  return {
    palmCenter: {
      x: Number(mcpMiddle.x.toFixed(4)),
      y: Number(mcpMiddle.y.toFixed(4)),
      z: Number((mcpMiddle.z ?? 0).toFixed(4)),
    },
    wrist: {
      x: Number(wrist.x.toFixed(4)),
      y: Number(wrist.y.toFixed(4)),
      z: Number((wrist.z ?? 0).toFixed(4)),
    },
    keyCoords: {
      wrist0: { x: Number(wrist.x.toFixed(3)), y: Number(wrist.y.toFixed(3)), z: Number((wrist.z ?? 0).toFixed(3)) },
      thumb4: { x: Number(landmarks[4].x.toFixed(3)), y: Number(landmarks[4].y.toFixed(3)), z: Number((landmarks[4].z ?? 0).toFixed(3)) },
      index8: { x: Number(landmarks[8].x.toFixed(3)), y: Number(landmarks[8].y.toFixed(3)), z: Number((landmarks[8].z ?? 0).toFixed(3)) },
      middleMcp9: { x: Number(mcpMiddle.x.toFixed(3)), y: Number(mcpMiddle.y.toFixed(3)), z: Number((mcpMiddle.z ?? 0).toFixed(3)) },
    },
    palmVector: {
      dx: Number(palmVec.x.toFixed(4)),
      dy: Number(palmVec.y.toFixed(4)),
      angleDeg: Number(palmAngleDeg.toFixed(1)),
    },
    palmSize: Number(palmSize.toFixed(4)),
    palmWidth: Number(palmWidth.toFixed(4)),
    pinchRatio: Number(pinchRatio.toFixed(3)),
    fingers,
    fourFingerExtendedCount,
    fourFingerCurledCount,
    totalExtendedCount: fourFingerExtendedCount + Number(fingers.thumb.extended),
    isFist,
  };
}

/**
 * Motor de gestos con calibración, zona muerta e histéresis.
 * Mantiene únicamente estado geométrico puro (sin timers ni efectos de red).
 */
export class GestureEngine {
  constructor(options = {}) {
    this.config = { ...GESTURE_DEFAULTS, ...options };
    this.calibration = {
      calibrated: false,
      neutralAngleDeg: -90,
      neutralCenter: { x: 0.35, y: 0.55 },
      neutralPalmSize: 0.2,
    };
    this.prevLeftCommand = null;
    this.prevRightCommand = null;
  }

  updateThresholds(partial) {
    this.config = { ...this.config, ...partial };
  }

  getThresholds() {
    return { ...this.config };
  }

  getCalibration() {
    return {
      calibrated: this.calibration.calibrated,
      neutralAngleDeg: this.calibration.neutralAngleDeg,
      neutralCenter: { ...this.calibration.neutralCenter },
      neutralPalmSize: this.calibration.neutralPalmSize,
    };
  }

  resetCalibration() {
    this.calibration = {
      calibrated: false,
      neutralAngleDeg: -90,
      neutralCenter: { x: 0.35, y: 0.55 },
      neutralPalmSize: 0.2,
    };
    this.prevLeftCommand = null;
    this.prevRightCommand = null;
    return this.getCalibration();
  }

  /**
   * Calibra el centro neutro, ángulo base (0->9) y tamaño de palma de referencia
   * a partir de la mano izquierda visible (o la primera mano disponible si solo hay una).
   */
  calibrateFromHands(rawHands) {
    if (!Array.isArray(rawHands) || rawHands.length === 0) {
      return { ok: false, reason: "Muestra la mano izquierda abierta en postura neutra para calibrar." };
    }
    const normalized = rawHands
      .map((h) => normalizeHandInput(h, this.config.mirroredInput))
      .filter(Boolean);

    const target = normalized.find((h) => h.physicalSide === "LEFT") || normalized[0];
    if (!target) {
      return { ok: false, reason: "Landmarks inválidos para calibración." };
    }

    const metrics = extractHandMetrics(target.landmarks, this.config);
    this.calibration = {
      calibrated: true,
      neutralAngleDeg: metrics.palmVector.angleDeg,
      neutralCenter: { ...metrics.palmCenter },
      neutralPalmSize: Math.max(metrics.palmSize, 0.05),
    };
    this.prevLeftCommand = null;

    return {
      ok: true,
      calibration: this.getCalibration(),
      sourceHand: target.physicalSide,
    };
  }

  /**
   * Interpreta la mano IZQUIERDA (desplazamiento 01..04 por inclinación 0->9 y centro calibrado + STOP por puño).
   */
  classifyLeftHand(metrics) {
    const cfg = this.config;
    const cal = this.calibration;

    if (metrics.isFist) {
      this.prevLeftCommand = "DETENER";
      return {
        command: "DETENER",
        gestureLabel: "Puño izquierdo (STOP)",
        status: "PRIORITY_STOP",
        heuristicScore: 0.96,
        metrics,
        details: {
          deltaAngleDeg: 0,
          verticalOffset: 0,
          scaleRatio: 1,
        },
      };
    }

    // Requiere palma abierta (>= 3 de los 4 dedos largos extendidos) para evitar disparos accidentales
    if (metrics.fourFingerExtendedCount < 3) {
      this.prevLeftCommand = null;
      return {
        command: null,
        gestureLabel: "Postura ambigua (izq.)",
        status: "AMBIGUOUS",
        heuristicScore: 0.25,
        metrics,
        details: {
          deltaAngleDeg: normalizeAngleDeltaDeg(metrics.palmVector.angleDeg, cal.neutralAngleDeg),
          verticalOffset: Number((cal.neutralCenter.y - metrics.palmCenter.y).toFixed(3)),
          scaleRatio: Number((metrics.palmSize / Math.max(cal.neutralPalmSize, 0.05)).toFixed(2)),
        },
      };
    }

    const deltaAngle = normalizeAngleDeltaDeg(metrics.palmVector.angleDeg, cal.neutralAngleDeg);
    const verticalOffset = cal.neutralCenter.y - metrics.palmCenter.y; // positivo = arriba, negativo = abajo
    const scaleRatio = metrics.palmSize / Math.max(cal.neutralPalmSize, 0.05);

    const details = {
      deltaAngleDeg: Number(deltaAngle.toFixed(1)),
      verticalOffset: Number(verticalOffset.toFixed(3)),
      scaleRatio: Number(scaleRatio.toFixed(2)),
    };

    // Palma invertida apuntando hacia abajo (dy > 0 cerca de +90° -> deltaAngle cercano a +-180°) => ATRAS
    const isPointingDown = Math.abs(deltaAngle) >= 135;
    if (isPointingDown) {
      this.prevLeftCommand = "ATRAS";
      return {
        command: "ATRAS",
        gestureLabel: "Palma inclinada abajo (ATRÁS)",
        status: "ACTIVE",
        heuristicScore: clamp((Math.abs(deltaAngle) - 120) / 60, 0.6, 0.98),
        metrics,
        details,
      };
    }

    // Histéresis para giro izquierdo / derecho por inclinación del vector 0->9
    const leftThresh = this.prevLeftCommand === "GIRAR_IZQUIERDA" ? cfg.tiltExitDeg : cfg.tiltEnterDeg;
    const rightThresh = this.prevLeftCommand === "GIRAR_DERECHA" ? cfg.tiltExitDeg : cfg.tiltEnterDeg;

    if (deltaAngle <= -leftThresh) {
      this.prevLeftCommand = "GIRAR_IZQUIERDA";
      const margin = clamp((Math.abs(deltaAngle) - cfg.tiltExitDeg) / 35, 0.55, 0.98);
      return {
        command: "GIRAR_IZQUIERDA",
        gestureLabel: `Inclinación izquierda (${deltaAngle.toFixed(0)}°)`,
        status: "ACTIVE",
        heuristicScore: Number(margin.toFixed(2)),
        metrics,
        details,
      };
    }

    if (deltaAngle >= rightThresh) {
      this.prevLeftCommand = "GIRAR_DERECHA";
      const margin = clamp((deltaAngle - cfg.tiltExitDeg) / 35, 0.55, 0.98);
      return {
        command: "GIRAR_DERECHA",
        gestureLabel: `Inclinación derecha (+${deltaAngle.toFixed(0)}°)`,
        status: "ACTIVE",
        heuristicScore: Number(margin.toFixed(2)),
        metrics,
        details,
      };
    }

    // Dentro del cono vertical neutro: arriba / empuje frontal = ADELANTE, abajo = ATRAS
    const upThresh = this.prevLeftCommand === "ADELANTE" ? cfg.verticalExitNorm : cfg.verticalEnterNorm;
    const downThresh = this.prevLeftCommand === "ATRAS" ? cfg.verticalExitNorm : cfg.verticalEnterNorm;

    if (verticalOffset >= upThresh || (cal.calibrated && scaleRatio >= cfg.forwardScaleEnter)) {
      this.prevLeftCommand = "ADELANTE";
      const margin = clamp(
        Math.max(verticalOffset / (cfg.verticalEnterNorm * 1.8), (scaleRatio - 1) / 0.45),
        0.55,
        0.97
      );
      return {
        command: "ADELANTE",
        gestureLabel: "Palma elevada / avance (ADELANTE)",
        status: "ACTIVE",
        heuristicScore: Number(margin.toFixed(2)),
        metrics,
        details,
      };
    }

    if (verticalOffset <= -downThresh) {
      this.prevLeftCommand = "ATRAS";
      const margin = clamp(Math.abs(verticalOffset) / (cfg.verticalEnterNorm * 1.8), 0.55, 0.97);
      return {
        command: "ATRAS",
        gestureLabel: "Palma descendida (ATRÁS)",
        status: "ACTIVE",
        heuristicScore: Number(margin.toFixed(2)),
        metrics,
        details,
      };
    }

    // Zona muerta calibrada
    this.prevLeftCommand = null;
    return {
      command: null,
      gestureLabel: "Zona muerta (Neutro)",
      status: "NEUTRAL",
      heuristicScore: 0.9,
      metrics,
      details,
    };
  }

  /**
   * Interpreta la mano DERECHA (mecanismos 05..12 según dedos extendidos y pinza 4<->8 + STOP por puño).
   */
  classifyRightHand(metrics) {
    const cfg = this.config;
    const { thumb, index, middle, ring, pinky } = metrics.fingers;

    // 1. Puño cerrado -> DETENER prioritario
    if (metrics.isFist) {
      this.prevRightCommand = "DETENER";
      return {
        command: "DETENER",
        gestureLabel: "Puño derecho (STOP)",
        status: "PRIORITY_STOP",
        heuristicScore: 0.96,
        metrics,
      };
    }

    // 2. Pinza pulgar (4) <-> índice (8) normalizada (tipo gesto OK 👌: dedo medio extendido y >=2 de medio/anular/meñique extendidos) -> LUZ_LED
    const pinchThresh = this.prevRightCommand === "LUZ_LED" ? cfg.pinchExitRatio : cfg.pinchEnterRatio;
    const otherThreeExtended = Number(middle.extended) + Number(ring.extended) + Number(pinky.extended);
    if (metrics.pinchRatio <= pinchThresh && middle.extended && otherThreeExtended >= 2) {
      this.prevRightCommand = "LUZ_LED";
      const margin = clamp(1 - metrics.pinchRatio / cfg.pinchExitRatio, 0.6, 0.98);
      return {
        command: "LUZ_LED",
        gestureLabel: `Pinza 4↔8 / OK (ratio ${metrics.pinchRatio.toFixed(2)})`,
        status: "ACTIVE",
        heuristicScore: Number(margin.toFixed(2)),
        metrics,
      };
    }

    // 3. Pulgar arriba 👍 / Pulgar abajo 👎 (solo pulgar extendido, otros 4 recogidos) -> SONIDO ON/OFF
    if (thumb.extended && metrics.fourFingerCurledCount === 4 && metrics.fourFingerExtendedCount === 0) {
      if (thumb.verticalDelta <= -0.18) {
        this.prevRightCommand = "ACTIVAR_SONIDO";
        return {
          command: "ACTIVAR_SONIDO",
          gestureLabel: "Pulgar arriba 👍 (Activar Sonido)",
          status: "ACTIVE",
          heuristicScore: clamp(Math.abs(thumb.verticalDelta) / 0.65, 0.65, 0.97),
          metrics,
        };
      }
      if (thumb.verticalDelta >= 0.18) {
        this.prevRightCommand = "DESACTIVAR_SONIDO";
        return {
          command: "DESACTIVAR_SONIDO",
          gestureLabel: "Pulgar abajo 👎 (Desactivar Sonido)",
          status: "ACTIVE",
          heuristicScore: clamp(thumb.verticalDelta / 0.65, 0.65, 0.97),
          metrics,
        };
      }
    }

    // 4. Solo índice extendido (1 dedo) -> SUBIR_BRAZO
    if (index.extended && !middle.extended && !ring.extended && !pinky.extended && !thumb.extended) {
      this.prevRightCommand = "SUBIR_BRAZO";
      return {
        command: "SUBIR_BRAZO",
        gestureLabel: "1 dedo — Índice (Subir Brazo)",
        status: "ACTIVE",
        heuristicScore: 0.92,
        metrics,
      };
    }

    // 5. Índice + Medio (2 dedos / V) -> BAJAR_BRAZO
    if (index.extended && middle.extended && !ring.extended && !pinky.extended && !thumb.extended) {
      this.prevRightCommand = "BAJAR_BRAZO";
      return {
        command: "BAJAR_BRAZO",
        gestureLabel: "2 dedos — Índice+Medio (Bajar Brazo)",
        status: "ACTIVE",
        heuristicScore: 0.92,
        metrics,
      };
    }

    // 6. Índice + Medio + Anular (3 dedos) -> MOVER_IZQUIERDA
    if (index.extended && middle.extended && ring.extended && !pinky.extended && !thumb.extended) {
      this.prevRightCommand = "MOVER_IZQUIERDA";
      return {
        command: "MOVER_IZQUIERDA",
        gestureLabel: "3 dedos (Mover Izquierda)",
        status: "ACTIVE",
        heuristicScore: 0.9,
        metrics,
      };
    }

    // 7. 4 dedos largos sin pulgar -> MOVER_DERECHA
    if (index.extended && middle.extended && ring.extended && pinky.extended && !thumb.extended) {
      this.prevRightCommand = "MOVER_DERECHA";
      return {
        command: "MOVER_DERECHA",
        gestureLabel: "4 dedos (Mover Derecha)",
        status: "ACTIVE",
        heuristicScore: 0.9,
        metrics,
      };
    }

    // 8. 5 dedos abiertos (palma derecha completa) -> CONTROL_REMOTO (Velocidad)
    if (thumb.extended && index.extended && middle.extended && ring.extended && pinky.extended) {
      this.prevRightCommand = "CONTROL_REMOTO";
      return {
        command: "CONTROL_REMOTO",
        gestureLabel: "5 dedos abiertos (Velocidad)",
        status: "ACTIVE",
        heuristicScore: 0.92,
        metrics,
      };
    }

    this.prevRightCommand = null;
    return {
      command: null,
      gestureLabel: "Postura ambigua (der.)",
      status: "AMBIGUOUS",
      heuristicScore: 0.2,
      metrics,
    };
  }

  /**
   * Evalúa un fotograma con 0, 1 o 2 manos y produce una salida determinista independiente de DOM/red.
   *
   * @param {Array<{landmarks: Array<{x:number,y:number,z?:number}>, handedness: string, handednessScore?: number}>} rawHands
   * @returns {{
   *   command: string | null,
   *   status: "NO_HANDS" | "NEUTRAL" | "AMBIGUOUS" | "ACTIVE" | "PRIORITY_STOP" | "CONFLICT",
   *   priorityImmediate: boolean,
   *   gestureLabel: string,
   *   heuristicScore: number,
   *   reason: string,
   *   hands: { LEFT: object | null, RIGHT: object | null }
   * }}
   */
  evaluate(rawHands) {
    if (!Array.isArray(rawHands) || rawHands.length === 0) {
      this.prevLeftCommand = null;
      this.prevRightCommand = null;
      return {
        command: null,
        status: "NO_HANDS",
        priorityImmediate: false,
        gestureLabel: "Sin manos detectadas",
        heuristicScore: 0,
        reason: "Sin manos visibles en el encuadre",
        hands: { LEFT: null, RIGHT: null },
      };
    }

    const normalizedList = rawHands
      .map((h) => normalizeHandInput(h, this.config.mirroredInput))
      .filter(Boolean);

    let leftHand = null;
    let rightHand = null;
    const ignoredHands = [];
    const minPalm = Number(this.config.minPalmSize ?? 0.105);
    const margin = Number(this.config.edgeMargin ?? 0.045);

    for (const h of normalizedList) {
      const metrics = extractHandMetrics(h.landmarks, this.config);
      const pc = metrics.palmCenter;
      const tooFar = minPalm > 0 && metrics.palmSize < minPalm;
      const atEdge =
        margin > 0 &&
        (pc.x < margin || pc.x > 1 - margin || pc.y < margin || pc.y > 1 - margin);

      // Filtro anti-movimientos ajenos: ignora manos de fondo/muy lejanas o cortadas en el borde
      if (tooFar || atEdge) {
        ignoredHands.push({
          physicalSide: h.physicalSide,
          reason: tooFar ? "TOO_FAR" : "AT_EDGE",
          palmSize: metrics.palmSize,
        });
        continue;
      }

      if (h.physicalSide === "LEFT" && !leftHand) {
        leftHand = {
          ...this.classifyLeftHand(metrics),
          physicalSide: "LEFT",
          handednessScore: h.handednessScore,
          landmarks: h.landmarks,
        };
      } else if (h.physicalSide === "RIGHT" && !rightHand) {
        rightHand = {
          ...this.classifyRightHand(metrics),
          physicalSide: "RIGHT",
          handednessScore: h.handednessScore,
          landmarks: h.landmarks,
        };
      }
    }

    if (!leftHand) this.prevLeftCommand = null;
    if (!rightHand) this.prevRightCommand = null;

    const hands = { LEFT: leftHand, RIGHT: rightHand };

    // Si solo había manos lejanas o en el borde, ignorar limpiamente sin disparar comandos
    if (!leftHand && !rightHand && ignoredHands.length > 0) {
      const firstIgnored = ignoredHands[0];
      return {
        command: null,
        status: "NEUTRAL",
        priorityImmediate: false,
        gestureLabel:
          firstIgnored.reason === "TOO_FAR"
            ? "Mano muy lejos (ignorada)"
            : "Mano en el borde (ignorada)",
        heuristicScore: 0,
        reason:
          firstIgnored.reason === "TOO_FAR"
            ? "Filtro anti-movimientos ajenos: acerca tu mano a la cámara"
            : "Filtro anti-movimientos ajenos: centra tu mano dentro del cuadro",
        ignoredHands,
        hands,
      };
    }

    // 1. PRIORIDAD MÁXIMA INMEDIATA: Ambos puños cerrados
    if (leftHand?.metrics?.isFist && rightHand?.metrics?.isFist) {
      return {
        command: "DETENER",
        status: "PRIORITY_STOP",
        priorityImmediate: true,
        gestureLabel: "Ambos puños cerrados (STOP prioritario)",
        heuristicScore: 0.99,
        reason: "Paro de emergencia inmediato: ambos puños cerrados",
        hands,
      };
    }

    // 2. PRIORIDAD INMEDIATA: Cualquier puño cerrado solicita STOP
    if (leftHand?.status === "PRIORITY_STOP" || rightHand?.status === "PRIORITY_STOP") {
      const src = leftHand?.status === "PRIORITY_STOP" ? leftHand : rightHand;
      return {
        command: "DETENER",
        status: "PRIORITY_STOP",
        priorityImmediate: true,
        gestureLabel: src.gestureLabel,
        heuristicScore: src.heuristicScore,
        reason: `Paro prioritario inmediato (${src.gestureLabel})`,
        hands,
      };
    }

    const leftActive = leftHand?.status === "ACTIVE" && leftHand.command;
    const rightActive = rightHand?.status === "ACTIVE" && rightHand.command;

    // 3. RESOLUCIÓN DE CONFLICTO: Un solo movimiento activo; dos órdenes simultáneas => DETENER inmediato
    if (leftActive && rightActive) {
      return {
        command: "DETENER",
        status: "CONFLICT",
        priorityImmediate: true,
        gestureLabel: `Conflicto: ${leftHand.command} + ${rightHand.command}`,
        heuristicScore: 0.95,
        reason: `Conflicto simultáneo (${leftHand.command} y ${rightHand.command}) resuelto con DETENER`,
        hands,
      };
    }

    // 4. Un único comando activo limpio
    if (leftActive) {
      return {
        command: leftHand.command,
        status: "ACTIVE",
        priorityImmediate: false,
        gestureLabel: leftHand.gestureLabel,
        heuristicScore: leftHand.heuristicScore,
        reason: `Mano izquierda: ${leftHand.gestureLabel}`,
        hands,
      };
    }

    if (rightActive) {
      return {
        command: rightHand.command,
        status: "ACTIVE",
        priorityImmediate: false,
        gestureLabel: rightHand.gestureLabel,
        heuristicScore: rightHand.heuristicScore,
        reason: `Mano derecha: ${rightHand.gestureLabel}`,
        hands,
      };
    }

    // 5. Postura ambigua o zona muerta neutra
    const isAmbiguous = leftHand?.status === "AMBIGUOUS" || rightHand?.status === "AMBIGUOUS";
    return {
      command: null,
      status: isAmbiguous ? "AMBIGUOUS" : "NEUTRAL",
      priorityImmediate: false,
      gestureLabel: isAmbiguous ? "Postura ambigua" : "En zona muerta (Neutro)",
      heuristicScore: isAmbiguous ? 0.2 : 0.9,
      reason: isAmbiguous
        ? "Gesto ambiguo sin coincidencia en catálogo"
        : "Mano en zona muerta calibrada (sin comando)",
      hands,
    };
  }
}

/**
 * Función pura y sin efectos secundarios (Requisito 9.1):
 * Recibe landmarks + lateralidad + configuración/calibración y devuelve un gesto candidato
 * junto con el siguiente estado de histéresis, sin mutar argumentos ni tocar DOM/red.
 *
 * @param {Array<{landmarks: Array<{x:number,y:number,z?:number}>, handedness: string, handednessScore?: number}>} rawHands
 * @param {{ config?: object, calibration?: object, prevLeftCommand?: string|null, prevRightCommand?: string|null }} [options]
 */
export function evaluateGesturePure(rawHands, options = {}) {
  const temp = new GestureEngine(options.config || {});
  if (options.calibration) {
    temp.calibration = {
      calibrated: Boolean(options.calibration.calibrated),
      neutralAngleDeg: Number(options.calibration.neutralAngleDeg ?? -90),
      neutralCenter: {
        x: Number(options.calibration.neutralCenter?.x ?? 0.35),
        y: Number(options.calibration.neutralCenter?.y ?? 0.55),
      },
      neutralPalmSize: Math.max(Number(options.calibration.neutralPalmSize ?? 0.2), 0.05),
    };
  }
  temp.prevLeftCommand = options.prevLeftCommand ?? null;
  temp.prevRightCommand = options.prevRightCommand ?? null;

  const result = temp.evaluate(rawHands);
  return {
    ...result,
    nextState: {
      prevLeftCommand: temp.prevLeftCommand,
      prevRightCommand: temp.prevRightCommand,
    },
  };
}

/**
 * Guía visual interactiva de los 13 movimientos (en lenguaje humano claro, sin jerga matemática).
 */
export const GESTURE_COACH_GUIDE = Object.freeze([
  Object.freeze({ id: "01", command: "ADELANTE",          hand: "LEFT",  emoji: "⬆️", shortName: "Adelante",       cue: "Mano IZQUIERDA abierta arriba del círculo" }),
  Object.freeze({ id: "02", command: "ATRAS",             hand: "LEFT",  emoji: "⬇️", shortName: "Atrás",          cue: "Mano IZQUIERDA abierta abajo del círculo" }),
  Object.freeze({ id: "03", command: "GIRAR_IZQUIERDA",   hand: "LEFT",  emoji: "↖️", shortName: "Girar Izq.",     cue: "Mano IZQUIERDA abierta inclinada a la izq." }),
  Object.freeze({ id: "04", command: "GIRAR_DERECHA",     hand: "LEFT",  emoji: "↗️", shortName: "Girar Der.",     cue: "Mano IZQUIERDA abierta inclinada a la der." }),
  Object.freeze({ id: "05", command: "MOVER_IZQUIERDA",   hand: "RIGHT", emoji: "🤟", shortName: "Mover Izq.",     cue: "Mano DERECHA: 3 dedos (índice+medio+anular)" }),
  Object.freeze({ id: "06", command: "MOVER_DERECHA",     hand: "RIGHT", emoji: "🖖", shortName: "Mover Der.",     cue: "Mano DERECHA: 4 dedos largos (pulgar guardado)" }),
  Object.freeze({ id: "07", command: "SUBIR_BRAZO",       hand: "RIGHT", emoji: "☝️", shortName: "Subir Brazo",    cue: "Mano DERECHA: solo 1 dedo (índice arriba)" }),
  Object.freeze({ id: "08", command: "BAJAR_BRAZO",       hand: "RIGHT", emoji: "✌️", shortName: "Bajar Brazo",    cue: "Mano DERECHA: 2 dedos (índice + medio)" }),
  Object.freeze({ id: "09", command: "LUZ_LED",           hand: "RIGHT", emoji: "👌", shortName: "Luz / LED",      cue: "Mano DERECHA: seña OK (pulgar+índice juntos)" }),
  Object.freeze({ id: "10", command: "ACTIVAR_SONIDO",    hand: "RIGHT", emoji: "👍", shortName: "Sonido ON",      cue: "Mano DERECHA: solo pulgar arriba" }),
  Object.freeze({ id: "11", command: "DESACTIVAR_SONIDO", hand: "RIGHT", emoji: "👎", shortName: "Sonido OFF",     cue: "Mano DERECHA: solo pulgar abajo" }),
  Object.freeze({ id: "12", command: "CONTROL_REMOTO",    hand: "RIGHT", emoji: "🖐️", shortName: "Velocidad",      cue: "Mano DERECHA: 5 dedos bien abiertos" }),
  Object.freeze({ id: "13", command: "DETENER",           hand: "BOTH",  emoji: "✊", shortName: "Detener (STOP)", cue: "Puño cerrado (150 ms) o botón DETENER" }),
]);

/**
 * Genera retroalimentación en tiempo real y en lenguaje claro para saber si estás haciendo bien cada gesto.
 */
export function getCoachFeedback(evalResult, targetCommand = null, thresholds = GESTURE_DEFAULTS, controllerSnap = null) {
  const prog = controllerSnap?.confirmProgress;
  const latched = controllerSnap?.ultimoComandoEnviado;
  const movingFast = Boolean(controllerSnap?.movingTooFast);
  const guideItem = targetCommand ? GESTURE_COACH_GUIDE.find((g) => g.command === targetCommand) : null;

  if (movingFast) {
    return {
      tone: "warn",
      matched: false,
      title: "✋ Mantén tu mano quieta un instante",
      hint: "Movimiento rápido ignorado (filtro anti-movimientos ajenos). Sostén la postura firme.",
    };
  }

  if (evalResult?.ignoredHands?.length > 0 && !evalResult.hands?.LEFT && !evalResult.hands?.RIGHT) {
    const why = evalResult.ignoredHands[0].reason;
    return {
      tone: "warn",
      matched: false,
      title: why === "TOO_FAR" ? "📏 Acerca tu mano a la cámara" : "🎯 Centra tu mano en el cuadro",
      hint:
        why === "TOO_FAR"
          ? "Tu mano está lejos (filtro anti-movimientos ajenos la ignora). Acércala al frente."
          : "Tu mano está muy cerca del borde de la pantalla. Muévela hacia el centro.",
    };
  }

  // Modo Práctica Guiada (usuario seleccionó un movimiento específico en la guía)
  if (guideItem) {
    const detectedCmd = evalResult?.command || null;
    if (detectedCmd === guideItem.command) {
      if (latched === guideItem.command) {
        return {
          tone: "success",
          matched: true,
          title: `✅ ¡Excelente! ${guideItem.id} · ${guideItem.shortName} confirmado`,
          hint: "Ya lo dominas y quedó activo/retenido. Puedes bajar la mano o elegir otro gesto para practicar.",
        };
      }
      if (prog?.active && prog.command === guideItem.command) {
        return {
          tone: "confirming",
          matched: true,
          title: `✨ ¡Bien! Mantén ${guideItem.id} · ${guideItem.shortName} quieto (${prog.percent}%)`,
          hint: `Sostén la postura sin moverla (${prog.elapsedMs}/${prog.thresholdMs} ms)...`,
        };
      }
      return {
        tone: "success",
        matched: true,
        title: `✅ ¡Postura correcta para ${guideItem.id} · ${guideItem.shortName}!`,
        hint: "Mantén esa postura firme medio segundo para confirmarla.",
      };
    }

    const left = evalResult?.hands?.LEFT;
    const right = evalResult?.hands?.RIGHT;

    if (!left && !right) {
      return {
        tone: "guide",
        matched: false,
        title: `🎯 Practicando ${guideItem.id} · ${guideItem.shortName} ${guideItem.emoji}`,
        hint: `${guideItem.cue}. Muestra tu mano frente a la cámara.`,
      };
    }

    if (guideItem.hand === "LEFT") {
      if (!left && right) {
        return {
          tone: "warn",
          matched: false,
          title: `🔄 Cambia a tu mano IZQUIERDA (${guideItem.id} · ${guideItem.shortName})`,
          hint: "Ahora estás mostrando tu mano DERECHA. Baja la derecha y levanta tu mano IZQUIERDA abierta.",
        };
      }
      if (left && right) {
        return {
          tone: "warn",
          matched: false,
          title: "☝️ Usa solo tu mano IZQUIERDA",
          hint: "Baja tu mano derecha para evitar conflicto y deja solo la IZQUIERDA abierta.",
        };
      }
      if (left && left.metrics.fourFingerExtendedCount < 3) {
        return {
          tone: "warn",
          matched: false,
          title: `✋ Abre bien tu mano IZQUIERDA (${guideItem.shortName})`,
          hint: `Solo tienes ${left.metrics.fourFingerExtendedCount} dedos largos estirados; abre la palma completa.`,
        };
      }
      const d = left?.details || {};
      const tiltNeed = thresholds?.tiltEnterDeg ?? 25;
      const vertNeed = thresholds?.verticalEnterNorm ?? 0.12;
      if (guideItem.command === "ADELANTE") {
        return {
          tone: "guide",
          matched: false,
          title: `⬆️ Sube un poco más tu mano IZQUIERDA`,
          hint: `Llevas altura ${d.verticalOffset ?? 0} (necesitas ≥ +${vertNeed}). Sube la palma por encima del círculo morado con dedos derechitos.`,
        };
      }
      if (guideItem.command === "ATRAS") {
        return {
          tone: "guide",
          matched: false,
          title: `⬇️ Baja un poco más tu mano IZQUIERDA`,
          hint: `Llevas altura ${d.verticalOffset ?? 0} (necesitas ≤ -${vertNeed}). Baja la palma por debajo del círculo o apunta los dedos hacia abajo.`,
        };
      }
      if (guideItem.command === "GIRAR_IZQUIERDA") {
        return {
          tone: "guide",
          matched: false,
          title: `↖️ Inclina más a la IZQUIERDA`,
          hint: `Inclinación actual ${d.deltaAngleDeg ?? 0}° (llega a ≤ -${tiltNeed}°). Gira tu palma como volante hacia la izquierda.`,
        };
      }
      if (guideItem.command === "GIRAR_DERECHA") {
        return {
          tone: "guide",
          matched: false,
          title: `↗️ Inclina más a la DERECHA`,
          hint: `Inclinación actual ${d.deltaAngleDeg ?? 0}° (llega a ≥ +${tiltNeed}°). Gira tu palma como volante hacia la derecha.`,
        };
      }
    }

    if (guideItem.hand === "RIGHT") {
      if (!right && left) {
        return {
          tone: "warn",
          matched: false,
          title: `🔄 Cambia a tu mano DERECHA (${guideItem.id} · ${guideItem.shortName})`,
          hint: "Ahora muestras la mano IZQUIERDA. Baja la izquierda y usa tu mano DERECHA.",
        };
      }
      if (left && right) {
        return {
          tone: "warn",
          matched: false,
          title: "☝️ Usa solo tu mano DERECHA",
          hint: "Baja tu mano izquierda para evitar conflicto y deja solo la DERECHA.",
        };
      }
      if (right) {
        const m = right.metrics;
        if (guideItem.command === "LUZ_LED") {
          return {
            tone: "guide",
            matched: false,
            title: "👌 Junta más pulgar e índice (seña OK)",
            hint: `Pinza actual ${m.pinchRatio} (llega a ≤ ${thresholds?.pinchEnterRatio ?? 0.38}) y mantén estirados dedo medio, anular y meñique.`,
          };
        }
        if (guideItem.command === "ACTIVAR_SONIDO" || guideItem.command === "DESACTIVAR_SONIDO") {
          const dirTxt = guideItem.command === "ACTIVAR_SONIDO" ? "ARRIBA 👍" : "ABAJO 👎";
          return {
            tone: "guide",
            matched: false,
            title: `Cierra los 4 dedos y apunta el pulgar hacia ${dirTxt}`,
            hint: `Tienes ${m.fourFingerExtendedCount} dedos largos abiertos; ciérralos en puño dejando solo el pulgar hacia ${dirTxt}.`,
          };
        }
        return {
          tone: "guide",
          matched: false,
          title: `🎯 Ajusta tus dedos para ${guideItem.id} · ${guideItem.shortName} ${guideItem.emoji}`,
          hint: `${guideItem.cue}. Ahora se detectan ${m.totalExtendedCount} dedos extendidos (${right.gestureLabel}).`,
        };
      }
    }

    return {
      tone: "guide",
      matched: false,
      title: `🎯 Practicando ${guideItem.id} · ${guideItem.shortName} ${guideItem.emoji}`,
      hint: guideItem.cue,
    };
  }

  // Modo Libre (sin objetivo seleccionado): muestra claramente qué ve la cámara
  if (prog?.active && prog.command) {
    const item = GESTURE_COACH_GUIDE.find((g) => g.command === prog.command);
    return {
      tone: prog.isStop ? "warn" : "confirming",
      matched: true,
      title: `${item?.emoji || "✨"} Confirmando ${item ? `${item.id} · ${item.shortName}` : prog.command} (${prog.percent}%)`,
      hint: `¡Bien hecho! Mantén quieta la mano (${prog.elapsedMs}/${prog.thresholdMs} ms)...`,
    };
  }

  if (evalResult?.command) {
    const item = GESTURE_COACH_GUIDE.find((g) => g.command === evalResult.command);
    return {
      tone: "success",
      matched: true,
      title: `✅ Detectado: ${item ? `${item.id} · ${item.shortName} ${item.emoji}` : evalResult.command}`,
      hint:
        latched === evalResult.command
          ? "Postura correcta y ya retenida (no envía duplicados). Puedes bajar la mano."
          : "Postura reconocida correctamente.",
    };
  }

  if (evalResult?.status === "NEUTRAL" && (evalResult.hands?.LEFT || evalResult.hands?.RIGHT)) {
    return {
      tone: "neutral",
      matched: false,
      title: "🟣 Mano en zona neutra (sin comando)",
      hint: latched && latched !== "DETENER"
        ? `Movimiento "${latched}" sigue retenido. Sube/inclina tu mano izq., cambia dedos con la der. o haz puño para parar.`
        : "Toca cualquier tarjeta de la guía para practicar un movimiento paso a paso, o pulsa Calibrar (C).",
    };
  }

  return {
    tone: "neutral",
    matched: false,
    title: "✨ Guía Interactiva lista · Toca cualquier movimiento para practicarlo",
    hint: latched && latched !== "DETENER"
      ? `Estado retenido activo: ${latched}. Haz puño (150 ms) o pulsa DETENER para parar.`
      : "Muestra una sola mano frente a la cámara. Los movimientos rápidos o lejanos se ignoran automáticamente.",
  };
}
