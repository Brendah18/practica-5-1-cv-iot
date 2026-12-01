/**
 * @file command-controller.test.js
 * Pruebas unitarias y funcionales de la máquina de estados segura (CommandController):
 * - Inicio desarmado en simulación local y bloqueo de envío real sin API+WSS.
 * - Hold-Time Debounce de 350 ms y filtro anti-ráfagas (ignora transiciones intermedias <350 ms).
 * - Enclavamiento de Estado Único (`ultimoComandoEnviado`): retiene el movimiento al bajar manos
 *   o en zona neutra sin enviar DETENER automático; modo opcional Auto-STOP si latchMode=false.
 * - Prioridad rápida de paro: puño cerrado en 120 ms (sin duplicados si ya está detenido) y botón STOP en 0 ms.
 * - Desarme fail-safe ante error HTTP o caída de WSS sin reproducción de comandos al reconectar.
 */

import { CommandController } from "../js/command-controller.js";

export function getCommandControllerTests() {
  return [
    {
      name: "Inicio seguro: desarmado, simulación local y bloquea modo remoto si API o WSS no están en línea",
      fn: (assert) => {
        const sent = [];
        const ctrl = new CommandController({
          sendRemoteCommand: async (c) => {
            sent.push(c);
            return { ok: true, status: 200, data: { evento: "MOVIMIENTO_INDIVIDUAL" } };
          },
        });

        assert.equal(ctrl.mode, "LOCAL");
        assert.equal(ctrl.armed, false);
        assert.equal(ctrl.latchMode, true, "Debe iniciar con Enclavamiento de Estado Único activado");
        assert.equal(ctrl.ultimoComandoEnviado, null);

        const tryRemoteOffline = ctrl.setMode("REMOTE");
        assert.equal(tryRemoteOffline.ok, false, "No debe permitir modo REMOTE con API/WSS caídos");
        assert.equal(ctrl.mode, "LOCAL");

        ctrl.setChannelHealth({ apiAvailable: true, wsAvailable: false });
        assert.equal(ctrl.setMode("REMOTE").ok, false, "No debe permitir REMOTE si falta WSS");

        ctrl.setChannelHealth({ apiAvailable: true, wsAvailable: true });
        assert.equal(ctrl.setMode("REMOTE").ok, true, "Debe permitir modo REMOTE cuando API y WSS están en línea");
        assert.equal(ctrl.armed, false, "Al cambiar a REMOTE debe permanecer desarmado hasta habilitación explícita");
        assert.equal(sent.length, 0);
      },
    },
    {
      name: "Hold-Time Debounce 450 ms, filtro de velocidad anti-movimientos ajenos y anti-ráfagas",
      fn: (assert) => {
        let clock = 1000;
        const sent = [];
        const ctrl = new CommandController({
          now: () => clock,
          sendRemoteCommand: async (c) => {
            sent.push(c);
            return { ok: true, status: 200, data: { evento: "MOVIMIENTO_INDIVIDUAL" } };
          },
        });
        ctrl.setChannelHealth({ apiAvailable: true, wsAvailable: true });
        ctrl.setMode("REMOTE");
        ctrl.setArmed(true);

        const evalSpeed = { command: "CONTROL_REMOTO", status: "ACTIVE", priorityImmediate: false, gestureLabel: "5 dedos" };
        const evalFour = { command: "MOVER_DERECHA", status: "ACTIVE", priorityImmediate: false, gestureLabel: "4 dedos" };
        const evalAdelante = { command: "ADELANTE", status: "ACTIVE", priorityImmediate: false, gestureLabel: "Avance" };

        // Transiciones rápidas de dedos (< 450 ms) -> deben ignorarse por completo (0 envíos)
        assert.equal(ctrl.processFrame(evalSpeed, 1000).action, "CONFIRMING");
        assert.equal(ctrl.processFrame(evalSpeed, 1250).action, "CONFIRMING");
        assert.equal(ctrl.processFrame(evalFour, 1300).action, "CONFIRMING");
        assert.equal(ctrl.processFrame(evalFour, 1500).action, "CONFIRMING");
        assert.equal(sent.length, 0, "Posturas intermedias <450 ms jamás deben disparar peticiones");

        // Movimiento rápido de mano cruzando la pantalla -> pausado por filtro de velocidad
        const moving1 = { command: "ADELANTE", status: "ACTIVE", priorityImmediate: false, gestureLabel: "Avance", hands: { LEFT: { metrics: { palmCenter: { x: 0.3, y: 0.5 } } }, RIGHT: null } };
        const moving2 = { command: "ADELANTE", status: "ACTIVE", priorityImmediate: false, gestureLabel: "Avance", hands: { LEFT: { metrics: { palmCenter: { x: 0.55, y: 0.5 } } }, RIGHT: null } };
        ctrl.processFrame(moving1, 1520);
        assert.equal(ctrl.processFrame(moving2, 1570).action, "MOVING_TOO_FAST", "Movimiento rápido debe pausar confirmación");

        // Postura objetivo sostenida quieta >= 450 ms (1600 -> 2060 ms)
        assert.equal(ctrl.processFrame(evalAdelante, 1600).action, "CONFIRMING");
        assert.equal(ctrl.processFrame(evalAdelante, 1900).action, "CONFIRMING");
        assert.ok(ctrl.getSnapshot().confirmProgress.percent > 60, "Debe reportar progreso visual de confirmación");
        assert.equal(sent.length, 0);

        assert.equal(ctrl.processFrame(evalAdelante, 2060).action, "DISPATCHED");
        assert.equal(sent.length, 1);
        assert.equal(sent[0].id_comando, 1);
        assert.equal(ctrl.ultimoComandoEnviado, "ADELANTE");
        assert.ok(sent[0].origen.length <= 30, "origen debe respetar max_length=30 del backend");

        // Fotogramas posteriores con el mismo gesto -> enclavado, 0 ráfagas
        assert.equal(ctrl.processFrame(evalAdelante, 2120).action, "HOLD_ACTIVE");
        assert.equal(ctrl.processFrame(evalAdelante, 2500).action, "HOLD_ACTIVE");
        assert.equal(sent.length, 1, "Prohibido enviar comandos repetidos por fotograma");
      },
    },
    {
      name: "Enclavamiento de Estado Único (State Latch): retiene último comando sin mano/neutro y soporta modo Auto-STOP opcional",
      fn: (assert) => {
        const sent = [];
        const ctrl = new CommandController({
          sendRemoteCommand: async (c) => {
            sent.push(c);
            return { ok: true, status: 200, data: { evento: "MOVIMIENTO_INDIVIDUAL" } };
          },
        });
        ctrl.setChannelHealth({ apiAvailable: true, wsAvailable: true });
        ctrl.setMode("REMOTE");
        ctrl.setArmed(true);

        const evalSubir = { command: "SUBIR_BRAZO", status: "ACTIVE", priorityImmediate: false, gestureLabel: "1 dedo" };
        ctrl.processFrame(evalSubir, 100);
        ctrl.processFrame(evalSubir, 560);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].nombre, "SUBIR_BRAZO");
        assert.equal(ctrl.ultimoComandoEnviado, "SUBIR_BRAZO");

        // Bajar mano / salir de cámara / zona neutra -> NO envía DETENER, mantiene estado retenido
        const noHands = { command: null, status: "NO_HANDS", priorityImmediate: false, gestureLabel: "Sin manos" };
        const neutral = { command: null, status: "NEUTRAL", priorityImmediate: false, gestureLabel: "Neutro" };
        assert.equal(ctrl.processFrame(noHands, 600).action, "LATCH_RETAINED");
        assert.equal(ctrl.processFrame(noHands, 1500).action, "LATCH_RETAINED");
        assert.equal(ctrl.processFrame(neutral, 2500).action, "LATCH_RETAINED");
        assert.equal(ctrl.ultimoComandoEnviado, "SUBIR_BRAZO", "Debe mantener retenido SUBIR_BRAZO");
        assert.equal(sent.length, 1, "No debe enviar DETENER automático en modo enclavamiento");

        // Si el usuario desactiva manualmente el enclavamiento (latchMode=false), pérdida >=200 ms envía Auto-STOP
        ctrl.setLatchMode(false);
        assert.equal(ctrl.processFrame(noHands, 3000).action, "WAITING_LOSS_TIMEOUT");
        assert.equal(ctrl.processFrame(noHands, 3220).action, "DISPATCH_LOSS_STOP");
        assert.equal(sent.length, 2);
        assert.equal(sent[1].id_comando, 13);
        assert.equal(ctrl.ultimoComandoEnviado, "DETENER");
      },
    },
    {
      name: "Paro rápido 150 ms (puño/conflicto sin duplicados) y botón STOP 0 ms; fail-safe desarma al caer WSS sin replay",
      fn: (assert) => {
        const sent = [];
        const ctrl = new CommandController({
          sendRemoteCommand: async (c) => {
            sent.push(c);
            return { ok: true, status: 200, data: { evento: "MOVIMIENTO_INDIVIDUAL" } };
          },
        });
        ctrl.setChannelHealth({ apiAvailable: true, wsAvailable: true });
        ctrl.setMode("REMOTE");
        ctrl.setArmed(true);

        const move = { command: "GIRAR_DERECHA", status: "ACTIVE", priorityImmediate: false, gestureLabel: "Giro Der" };
        ctrl.processFrame(move, 1000);
        ctrl.processFrame(move, 1460);
        assert.equal(sent.length, 1);

        // Puño cerrado visual: requiere 150 ms (filtra glitches de 1 frame)
        const fist = { command: "DETENER", status: "PRIORITY_STOP", priorityImmediate: true, reason: "Puño cerrado" };
        assert.equal(ctrl.processFrame(fist, 1500).action, "CONFIRMING_STOP");
        assert.equal(ctrl.processFrame(fist, 1600).action, "CONFIRMING_STOP");
        assert.equal(sent.length, 1, "Puño <150 ms todavía no debe disparar");

        assert.equal(ctrl.processFrame(fist, 1660).action, "DISPATCH_PRIORITY_STOP");
        assert.equal(sent.length, 2);
        assert.equal(sent[1].nombre, "DETENER");
        assert.equal(ctrl.ultimoComandoEnviado, "DETENER");

        // Seguir mostrando puño cuando ya está detenido -> cero envíos duplicados de DETENER
        assert.equal(ctrl.processFrame(fist, 1800).action, "HOLD_STOP");
        assert.equal(sent.length, 2, "No debe spamear DETENER si ultimoComandoEnviado ya es DETENER");

        // Reanudar movimiento y simular caída de WSS -> desarma y envía STOP por API aún viva
        ctrl.processFrame(move, 2000);
        ctrl.processFrame(move, 2460);
        assert.equal(sent.length, 3);

        ctrl.setChannelHealth({ wsAvailable: false });
        assert.equal(ctrl.armed, false, "Debe desarmar automáticamente ante caída de WSS");
        assert.equal(sent.length, 4);
        assert.equal(sent[3].nombre, "DETENER");

        // Reconecta WSS -> NUNCA debe reproducir comandos pendientes
        ctrl.setChannelHealth({ wsAvailable: true });
        assert.equal(ctrl.armed, false, "Tras reconectar WSS debe seguir desarmado");
        assert.equal(sent.length, 4, "Cero reproducción de comandos tras reconectar");
      },
    },
    {
      name: "Error HTTP desarma el controlador y registra fallo sin simular éxito",
      fn: async (assert) => {
        let calls = 0;
        const ctrl = new CommandController({
          sendRemoteCommand: async () => {
            calls += 1;
            const err = new Error("HTTP 503 RDS no disponible");
            err.status = 503;
            throw err;
          },
        });
        ctrl.setChannelHealth({ apiAvailable: true, wsAvailable: true });
        ctrl.setMode("REMOTE");
        ctrl.setArmed(true);

        const move = { command: "ADELANTE", status: "ACTIVE", priorityImmediate: false, gestureLabel: "Avance" };
        ctrl.processFrame(move, 100);
        ctrl.processFrame(move, 560);

        await new Promise((r) => setTimeout(r, 30));

        assert.equal(ctrl.armed, false, "Error HTTP debe desarmar el control");
        assert.equal(ctrl.lastHttpResult.ok, false, "No debe simular éxito tras error HTTP");
        assert.ok(calls >= 1);
      },
    },
    {
      name: "Correlación de eventos WSS sin atribuir ejecución física",
      fn: (assert) => {
        const ctrl = new CommandController();
        ctrl.setArmed(true);
        ctrl.processFrame({ command: "BAJAR_BRAZO", status: "ACTIVE", priorityImmediate: false, gestureLabel: "2 dedos" }, 0);
        ctrl.processFrame({ command: "BAJAR_BRAZO", status: "ACTIVE", priorityImmediate: false, gestureLabel: "2 dedos" }, 460);

        ctrl.recordWsEvent({
          evento: "MOVIMIENTO_INDIVIDUAL",
          id_vehiculo: 1,
          id_comando: 8,
          comando: "BAJAR_BRAZO",
          origen: "CV-LAB",
          estado: { fecha_actualizacion: "2026-11-30T12:00:00" },
        });

        const snap = ctrl.getSnapshot();
        assert.equal(snap.lastWsEvent.correlated, true);
        assert.ok(
          snap.lastWsEvent.physicalDisclaimer.includes("no garantiza ejecución física"),
          "Debe incluir descargo explícito respecto a ejecución física"
        );
      },
    },
    {
      name: "Estados explícitos (6.1: DESARMADO/LOCAL/ARMADO/ENVIANDO/ERROR), API iniciar/detener/actualizar (9.2) y descarte de respuesta tardía tras STOP (7.5)",
      fn: async (assert) => {
        let resolveSlowReq;
        const slowPromise = new Promise((r) => {
          resolveSlowReq = r;
        });
        let reqCount = 0;

        const ctrl = new CommandController({
          sendRemoteCommand: async (c) => {
            reqCount += 1;
            if (c.nombre === "ADELANTE") {
              return slowPromise;
            }
            return { ok: true, status: 200, data: { evento: "MOVIMIENTO_INDIVIDUAL" } };
          },
        });

        assert.equal(ctrl.getSnapshot().systemState, "DESARMADO");
        ctrl.iniciar();
        assert.equal(ctrl.getSnapshot().systemState, "LOCAL");

        ctrl.setChannelHealth({ apiAvailable: true, wsAvailable: true });
        ctrl.setMode("REMOTE");
        assert.equal(ctrl.getSnapshot().systemState, "DESARMADO");
        ctrl.iniciar();
        assert.equal(ctrl.getSnapshot().systemState, "ARMADO");

        // Iniciar envío lento de ADELANTE (450 ms) -> estado pasa a ENVIANDO
        const move = { command: "ADELANTE", status: "ACTIVE", priorityImmediate: false, gestureLabel: "Avance" };
        ctrl.actualizar(move, 100);
        ctrl.actualizar(move, 560);
        assert.equal(ctrl.getSnapshot().systemState, "ENVIANDO");

        // Ejecutar STOP prioritario inmediato (0 ms) mientras ADELANTE sigue en vuelo
        ctrl.detener("STOP inmediato antes de respuesta tardía");
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(ctrl.ultimoComandoEnviado, "DETENER");

        // Respuesta tardía de ADELANTE -> debe ignorarse (no sobrescribir ni reanudar)
        resolveSlowReq({ ok: true, status: 200, data: { evento: "MOVIMIENTO_INDIVIDUAL", comando: "ADELANTE" } });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(ctrl.ultimoComandoEnviado, "DETENER", "Respuesta tardía jamás debe reanudar ADELANTE tras STOP");
        assert.ok(reqCount >= 2);

        // Caída de WSS estando armado -> estado ERROR
        ctrl.setChannelHealth({ wsAvailable: false });
        assert.equal(ctrl.getSnapshot().systemState, "ERROR", "Fallo de canal armado debe transicionar a ERROR");
      },
    },
  ];
}
