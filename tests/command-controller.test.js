/**
 * @file command-controller.test.js
 * Pruebas unitarias y funcionales de la máquina de estados segura (CommandController):
 * - Inicio desarmado en simulación local y bloqueo de envío real sin API+WSS.
 * - Confirmación estable de 250 ms y anti-ráfagas (un solo envío por transición).
 * - Pérdida de seguimiento o gesto ambiguo >= 200 ms => DETENER.
 * - Prioridad inmediata para puños, conflicto y botón DETENER.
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
      name: "Estabilidad 250 ms y anti-ráfagas: no envía en <250 ms y envía una sola vez tras confirmar",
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

        const evalAdelante = { command: "ADELANTE", status: "ACTIVE", priorityImmediate: false, gestureLabel: "Avance" };

        // t=1000 ms (0 ms transcurridos) -> confirmando
        assert.equal(ctrl.processFrame(evalAdelante, 1000).action, "CONFIRMING");
        assert.equal(sent.length, 0);

        // t=1200 ms (200 ms < 250 ms) -> aún confirmando
        assert.equal(ctrl.processFrame(evalAdelante, 1200).action, "CONFIRMING");
        assert.equal(sent.length, 0);

        // t=1255 ms (>= 250 ms) -> despacha exactamente 1 vez
        assert.equal(ctrl.processFrame(evalAdelante, 1255).action, "DISPATCHED");
        assert.equal(sent.length, 1);
        assert.equal(sent[0].id_comando, 1);
        assert.ok(sent[0].origen.length <= 30, "origen debe respetar max_length=30 del backend");

        // Fotogramas posteriores con el mismo gesto -> NO debe enviar ráfagas
        assert.equal(ctrl.processFrame(evalAdelante, 1300).action, "HOLD_ACTIVE");
        assert.equal(ctrl.processFrame(evalAdelante, 1400).action, "HOLD_ACTIVE");
        assert.equal(sent.length, 1, "Prohibido enviar comandos por fotograma");
      },
    },
    {
      name: "Pérdida de manos o gesto ambiguo >= 200 ms activa DETENER automáticamente",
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

        const evalMove = { command: "SUBIR_BRAZO", status: "ACTIVE", priorityImmediate: false, gestureLabel: "1 dedo" };
        ctrl.processFrame(evalMove, 100);
        ctrl.processFrame(evalMove, 360);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].nombre, "SUBIR_BRAZO");

        const noHands = { command: null, status: "NO_HANDS", priorityImmediate: false, gestureLabel: "Sin manos" };
        // t=400 (0 ms pérdida) y t=550 (150 ms < 200 ms) -> esperando timeout
        assert.equal(ctrl.processFrame(noHands, 400).action, "WAITING_LOSS_TIMEOUT");
        assert.equal(ctrl.processFrame(noHands, 550).action, "WAITING_LOSS_TIMEOUT");
        assert.equal(sent.length, 1);

        // t=610 (210 ms >= 200 ms) -> dispara DETENER (id 13)
        assert.equal(ctrl.processFrame(noHands, 610).action, "DISPATCH_LOSS_STOP");
        assert.equal(sent.length, 2);
        assert.equal(sent[1].id_comando, 13);
        assert.equal(sent[1].nombre, "DETENER");
      },
    },
    {
      name: "Prioridad inmediata (0 ms) para conflicto y ambos puños; fail-safe desarma al caer WSS sin reproducir comandos al reconectar",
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
        ctrl.processFrame(move, 1260);
        assert.equal(sent.length, 1);

        // Conflicto simultáneo -> 0 ms STOP inmediato
        const conflict = { command: "DETENER", status: "CONFLICT", priorityImmediate: true, reason: "Conflicto" };
        assert.equal(ctrl.processFrame(conflict, 1270).action, "DISPATCH_PRIORITY_STOP");
        assert.equal(sent.length, 2);
        assert.equal(sent[1].nombre, "DETENER");

        // Reanudar movimiento y simular caída de WSS
        ctrl.processFrame(move, 2000);
        ctrl.processFrame(move, 2260);
        assert.equal(sent.length, 3);

        // Cae WSS -> desarma y solicita STOP por API aún viva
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
        ctrl.processFrame(move, 400);

        // Esperar resolución de promesas del rechazo HTTP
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
        ctrl.processFrame({ command: "BAJAR_BRAZO", status: "ACTIVE", priorityImmediate: false, gestureLabel: "2 dedos" }, 300);

        ctrl.recordWsEvent({
          evento: "MOVIMIENTO_INDIVIDUAL",
          id_vehiculo: 1,
          id_comando: 8,
          comando: "BAJAR_BRAZO",
          origen: "CV-LAB",
          estado: { fecha_actualizacion: "2026-11-26T12:00:00" },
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

        // Iniciar envío lento de ADELANTE -> estado pasa a ENVIANDO
        const move = { command: "ADELANTE", status: "ACTIVE", priorityImmediate: false, gestureLabel: "Avance" };
        ctrl.actualizar(move, 100);
        ctrl.actualizar(move, 360);
        assert.equal(ctrl.getSnapshot().systemState, "ENVIANDO");

        // Ejecutar STOP prioritario mientras ADELANTE sigue en vuelo
        ctrl.detener("STOP inmediato antes de respuesta tardía");
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(ctrl.activeCommand, "DETENER");

        // Ahora llega la respuesta tardía de ADELANTE -> debe ignorarse (no sobrescribir ni reanudar)
        resolveSlowReq({ ok: true, status: 200, data: { evento: "MOVIMIENTO_INDIVIDUAL", comando: "ADELANTE" } });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(ctrl.activeCommand, "DETENER", "Respuesta tardía jamás debe reanudar ADELANTE tras STOP");
        assert.ok(reqCount >= 2);

        // Caída de WSS estando armado -> estado ERROR
        ctrl.setChannelHealth({ wsAvailable: false });
        assert.equal(ctrl.getSnapshot().systemState, "ERROR", "Fallo de canal armado debe transicionar a ERROR");
      },
    },
  ];
}
