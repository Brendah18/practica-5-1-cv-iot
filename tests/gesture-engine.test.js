/**
 * @file gesture-engine.test.js
 * Pruebas unitarias de geometría y clasificación de gestos con landmarks sintéticos de 21 puntos.
 */

import {
  GestureEngine,
  angleAtJointDeg,
  distance2D,
  evaluateGesturePure,
  extractHandMetrics,
  normalizeHandInput,
} from "../js/gesture-engine.js";

/**
 * Generador determinista de una mano sintética de 21 landmarks en coordenadas normalizadas (0..1).
 * Por defecto construye una mano vertical mirando hacia arriba (ángulo 0->9 = -90°).
 */
export function buildSyntheticHand({
  centerX = 0.35,
  centerY = 0.55,
  palmSize = 0.2,
  tiltDeg = 0, // 0 = vertical arriba (-90°), negativo = izquierda, positivo = derecha, 180 = abajo
  thumb = "curled", // "extended" | "curled" | "up" | "down" | "pinch"
  index = true,
  middle = true,
  ring = true,
  pinky = true,
} = {}) {
  const rad = (tiltDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  // Transforma coordenadas locales (origin en MCP medio 9; +x = derecha, -y = arriba) al plano normalizado
  const toWorld = (lx, ly) => ({
    x: centerX + (lx * cos - ly * sin) * palmSize,
    y: centerY + (lx * sin + ly * cos) * palmSize,
    z: 0,
  });

  const pts = new Array(21);
  // 0: Muñeca directamente debajo de MCP medio (9)
  pts[0] = toWorld(0, 1.0);

  // Base MCPs (5: índice, 9: medio, 13: anular, 17: meñique)
  const fingerDefs = [
    { mcp: 5, x: -0.34, y: 0.05, ext: index },
    { mcp: 9, x: 0.0, y: 0.0, ext: middle },
    { mcp: 13, x: 0.3, y: 0.06, ext: ring },
    { mcp: 17, x: 0.56, y: 0.18, ext: pinky },
  ];

  for (const f of fingerDefs) {
    pts[f.mcp] = toWorld(f.x, f.y);
    if (f.ext) {
      // Dedo recto hacia arriba (~180° en PIP y DIP)
      pts[f.mcp + 1] = toWorld(f.x, f.y - 0.35);
      pts[f.mcp + 2] = toWorld(f.x, f.y - 0.65);
      pts[f.mcp + 3] = toWorld(f.x, f.y - 0.92);
    } else {
      // Dedo flexionado sobre la palma (PIP ~70°, punta más cerca de la muñeca que PIP)
      pts[f.mcp + 1] = toWorld(f.x, f.y - 0.2);
      pts[f.mcp + 2] = toWorld(f.x + 0.04, f.y + 0.12);
      pts[f.mcp + 3] = toWorld(f.x + 0.05, f.y + 0.36);
    }
  }

  // Pulgar (1..4)
  pts[1] = toWorld(-0.42, 0.72);
  if (thumb === "extended") {
    pts[2] = toWorld(-0.62, 0.45);
    pts[3] = toWorld(-0.85, 0.22);
    pts[4] = toWorld(-1.05, 0.0);
  } else if (thumb === "up") {
    pts[2] = toWorld(-0.56, 0.4);
    pts[3] = toWorld(-0.56, 0.02);
    pts[4] = toWorld(-0.56, -0.38);
  } else if (thumb === "down") {
    pts[1] = toWorld(-0.42, 0.35);
    pts[2] = toWorld(-0.56, 0.62);
    pts[3] = toWorld(-0.56, 0.96);
    pts[4] = toWorld(-0.56, 1.32);
  } else if (thumb === "pinch") {
    // Gesto OK: índice curvado hacia pulgar de modo que dist(4, 8) / palmSize ~= 0.14 <= 0.38
    pts[6] = toWorld(-0.34, -0.22);
    pts[7] = toWorld(-0.48, -0.14);
    pts[8] = toWorld(-0.52, 0.02);
    pts[2] = toWorld(-0.56, 0.45);
    pts[3] = toWorld(-0.58, 0.22);
    pts[4] = toWorld(-0.5, 0.12);
  } else {
    // Pulgar recogido contra la palma (para puño o 1..4 dedos)
    pts[2] = toWorld(-0.4, 0.45);
    pts[3] = toWorld(-0.2, 0.38);
    pts[4] = toWorld(-0.02, 0.44);
  }

  return pts;
}

export function getGestureEngineTests() {
  return [
    {
      name: "Geometría base: vector 0→9, ángulos de dedo extendido (~180°) y tamaño de palma",
      fn: (assert) => {
        const lm = buildSyntheticHand({ palmSize: 0.22, thumb: "extended" });
        const metrics = extractHandMetrics(lm);
        assert.approx(metrics.palmSize, 0.22, 0.01, "Tamaño de palma debe coincidir con dist(0,9)");
        assert.approx(metrics.palmVector.angleDeg, -90, 1.5, "Mano vertical debe tener ángulo -90°");
        assert.ok(metrics.fingers.index.pipAngle > 170, "Índice extendido debe tener PIP > 170°");
        assert.equal(metrics.totalExtendedCount, 5, "Deben detectarse 5 dedos extendidos");
        assert.approx(angleAtJointDeg({ x: 0, y: 1 }, { x: 0, y: 0 }, { x: 1, y: 0 }), 90, 0.1);
        assert.approx(distance2D({ x: 0, y: 0 }, { x: 3, y: 4 }), 5, 0.001);
      },
    },
    {
      name: "Espejo y lateralidad: separa handednessScore de heuristicScore sin invertir mano física",
      fn: (assert) => {
        const rawLeftInMirroredSelfie = {
          landmarks: buildSyntheticHand({ centerX: 0.7 }),
          handedness: "Right", // En cámara frontal cruda MediaPipe reporta la mano izquierda como "Right"
          handednessScore: 0.93,
        };
        const norm = normalizeHandInput(rawLeftInMirroredSelfie, true);
        assert.equal(norm.physicalSide, "LEFT", "Debe mapearse a mano izquierda física");
        assert.approx(norm.landmarks[9].x, 0.3, 0.001, "Coordenada X debe reflejarse en espejo (1 - x)");
        assert.approx(norm.handednessScore, 0.93, 0.001, "handednessScore debe preservarse separado");
      },
    },
    {
      name: "Calibración + Zona muerta izquierda => NEUTRAL sin comando",
      fn: (assert) => {
        const engine = new GestureEngine({ mirroredInput: false });
        const neutralLeft = [{ landmarks: buildSyntheticHand({ centerX: 0.32, centerY: 0.56 }), handedness: "Left", handednessScore: 0.95 }];
        const cal = engine.calibrateFromHands(neutralLeft);
        assert.ok(cal.ok, "La calibración debe completarse");
        const res = engine.evaluate(neutralLeft);
        assert.equal(res.status, "NEUTRAL");
        assert.equal(res.command, null);
      },
    },
    {
      name: "Mano izquierda 01 ADELANTE y 02 ATRAS por desplazamiento vertical calibrado",
      fn: (assert) => {
        const engine = new GestureEngine({ mirroredInput: false });
        engine.calibrateFromHands([{ landmarks: buildSyntheticHand({ centerY: 0.55 }), handedness: "Left" }]);

        const up = engine.evaluate([{ landmarks: buildSyntheticHand({ centerY: 0.42 }), handedness: "Left" }]);
        assert.equal(up.command, "ADELANTE", "Palma elevada sobre zona muerta => ADELANTE");

        const down = engine.evaluate([{ landmarks: buildSyntheticHand({ centerY: 0.68 }), handedness: "Left" }]);
        assert.equal(down.command, "ATRAS", "Palma descendida bajo zona muerta => ATRAS");
      },
    },
    {
      name: "Mano izquierda 03 GIRAR_IZQUIERDA y 04 GIRAR_DERECHA + histéresis angular",
      fn: (assert) => {
        const engine = new GestureEngine({ mirroredInput: false });
        engine.calibrateFromHands([{ landmarks: buildSyntheticHand({ tiltDeg: 0 }), handedness: "Left" }]);

        // Entrar a giro izquierda (-26° <= -22°)
        const leftEnter = engine.evaluate([{ landmarks: buildSyntheticHand({ tiltDeg: -26 }), handedness: "Left" }]);
        assert.equal(leftEnter.command, "GIRAR_IZQUIERDA");

        // Histéresis: a -18° (entre -22° y -15°) debe mantenerse en GIRAR_IZQUIERDA
        const leftHold = engine.evaluate([{ landmarks: buildSyntheticHand({ tiltDeg: -18 }), handedness: "Left" }]);
        assert.equal(leftHold.command, "GIRAR_IZQUIERDA", "Histéresis debe mantener GIRAR_IZQUIERDA en -18°");

        // Salir al volver a -8° (dentro de zona muerta)
        const backNeutral = engine.evaluate([{ landmarks: buildSyntheticHand({ tiltDeg: -8 }), handedness: "Left" }]);
        assert.equal(backNeutral.status, "NEUTRAL");
        assert.equal(backNeutral.command, null);

        // Entrar a giro derecha (+26° >= +22°)
        const rightEnter = engine.evaluate([{ landmarks: buildSyntheticHand({ tiltDeg: 26 }), handedness: "Left" }]);
        assert.equal(rightEnter.command, "GIRAR_DERECHA");
      },
    },
    {
      name: "Mano derecha mecanismos 05..08 (3 dedos, 4 dedos, 1 dedo, 2 dedos)",
      fn: (assert) => {
        const engine = new GestureEngine({ mirroredInput: false });
        const r1 = engine.evaluate([{ landmarks: buildSyntheticHand({ index: true, middle: false, ring: false, pinky: false, thumb: "curled" }), handedness: "Right" }]);
        assert.equal(r1.command, "SUBIR_BRAZO", "1 dedo => 07 SUBIR_BRAZO");

        const r2 = engine.evaluate([{ landmarks: buildSyntheticHand({ index: true, middle: true, ring: false, pinky: false, thumb: "curled" }), handedness: "Right" }]);
        assert.equal(r2.command, "BAJAR_BRAZO", "2 dedos => 08 BAJAR_BRAZO");

        const r3 = engine.evaluate([{ landmarks: buildSyntheticHand({ index: true, middle: true, ring: true, pinky: false, thumb: "curled" }), handedness: "Right" }]);
        assert.equal(r3.command, "MOVER_IZQUIERDA", "3 dedos => 05 MOVER_IZQUIERDA");

        const r4 = engine.evaluate([{ landmarks: buildSyntheticHand({ index: true, middle: true, ring: true, pinky: true, thumb: "curled" }), handedness: "Right" }]);
        assert.equal(r4.command, "MOVER_DERECHA", "4 dedos => 06 MOVER_DERECHA");
      },
    },
    {
      name: "Mano derecha auxiliares 09 LUZ_LED (pinza 4↔8), 10/11 SONIDO (pulgar) y 12 VELOCIDAD (5 dedos)",
      fn: (assert) => {
        const engine = new GestureEngine({ mirroredInput: false });

        const pinch = engine.evaluate([{ landmarks: buildSyntheticHand({ thumb: "pinch", index: false, middle: true, ring: true, pinky: true }), handedness: "Right" }]);
        assert.equal(pinch.command, "LUZ_LED", "Pinza 4↔8 normalizada => 09 LUZ_LED");

        const thumbUp = engine.evaluate([{ landmarks: buildSyntheticHand({ thumb: "up", index: false, middle: false, ring: false, pinky: false }), handedness: "Right" }]);
        assert.equal(thumbUp.command, "ACTIVAR_SONIDO", "Pulgar arriba => 10 ACTIVAR_SONIDO");

        const thumbDown = engine.evaluate([{ landmarks: buildSyntheticHand({ thumb: "down", index: false, middle: false, ring: false, pinky: false }), handedness: "Right" }]);
        assert.equal(thumbDown.command, "DESACTIVAR_SONIDO", "Pulgar abajo => 11 DESACTIVAR_SONIDO");

        const five = engine.evaluate([{ landmarks: buildSyntheticHand({ thumb: "extended", index: true, middle: true, ring: true, pinky: true }), handedness: "Right" }]);
        assert.equal(five.command, "CONTROL_REMOTO", "5 dedos abiertos => 12 CONTROL_REMOTO");
      },
    },
    {
      name: "Seguridad: ambos puños => DETENER inmediato; conflicto izquierda+derecha => DETENER inmediato; sin manos => NO_HANDS",
      fn: (assert) => {
        const engine = new GestureEngine({ mirroredInput: false });
        const fist = () => buildSyntheticHand({ thumb: "curled", index: false, middle: false, ring: false, pinky: false });

        const bothFists = engine.evaluate([
          { landmarks: fist(), handedness: "Left" },
          { landmarks: fist(), handedness: "Right" },
        ]);
        assert.equal(bothFists.command, "DETENER");
        assert.equal(bothFists.status, "PRIORITY_STOP");
        assert.ok(bothFists.priorityImmediate, "Ambos puños deben tener prioridad inmediata");

        const conflict = engine.evaluate([
          { landmarks: buildSyntheticHand({ tiltDeg: -30 }), handedness: "Left" },
          { landmarks: buildSyntheticHand({ index: true, middle: false, ring: false, pinky: false, thumb: "curled" }), handedness: "Right" },
        ]);
        assert.equal(conflict.command, "DETENER");
        assert.equal(conflict.status, "CONFLICT");
        assert.ok(conflict.priorityImmediate, "Conflicto simultáneo debe resolverse con STOP inmediato");

        const noHands = engine.evaluate([]);
        assert.equal(noHands.status, "NO_HANDS");
        assert.equal(noHands.command, null);
      },
    },
    {
      name: "Casos borde (11.2): mano invertida (180° => ATRAS), gesto ambiguo, umbrales dinámicos y función pura evaluateGesturePure",
      fn: (assert) => {
        const engine = new GestureEngine({ mirroredInput: false });
        engine.calibrateFromHands([{ landmarks: buildSyntheticHand({ tiltDeg: 0 }), handedness: "Left" }]);

        // Mano izquierda invertida (dedos apuntando hacia abajo, 180°) => 02 ATRAS
        const inverted = engine.evaluate([{ landmarks: buildSyntheticHand({ tiltDeg: 180 }), handedness: "Left" }]);
        assert.equal(inverted.command, "ATRAS", "Mano invertida hacia abajo debe mapearse a ATRAS");

        // Postura ambigua en mano derecha (solo anular y meñique extendidos) => AMBIGUOUS sin comando
        const ambiguous = engine.evaluate([
          { landmarks: buildSyntheticHand({ thumb: "curled", index: false, middle: false, ring: true, pinky: true }), handedness: "Right" },
        ]);
        assert.equal(ambiguous.status, "AMBIGUOUS", "Postura no contemplada debe clasificarse como AMBIGUOUS");
        assert.equal(ambiguous.command, null);

        // Cambio dinámico de umbral angular: subir tiltEnterDeg a 35° hace que +26° quede en zona muerta
        engine.updateThresholds({ tiltEnterDeg: 35, tiltExitDeg: 28 });
        const insideNewDeadzone = engine.evaluate([{ landmarks: buildSyntheticHand({ tiltDeg: 26 }), handedness: "Left" }]);
        assert.equal(insideNewDeadzone.status, "NEUTRAL", "Con umbral 35°, +26° debe quedar en zona muerta");

        // Función pura sin estado mutable (Requisito 9.1) + coordenadas x,y,z preservadas (5.1)
        const pureOut = evaluateGesturePure(
          [{ landmarks: buildSyntheticHand({ index: true, middle: false, ring: false, pinky: false, thumb: "curled" }), handedness: "Right", handednessScore: 0.94 }],
          { config: { mirroredInput: false } }
        );
        assert.equal(pureOut.command, "SUBIR_BRAZO");
        assert.ok(pureOut.hands.RIGHT.metrics.keyCoords.wrist0.z === 0, "Debe preservar coordenada z en keyCoords");
      },
    },
  ];
}
