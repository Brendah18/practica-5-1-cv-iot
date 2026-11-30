# Laboratorio de Visión por Computadora para IoT (MediaPipe Hand Landmarker)

Aplicación web independiente, modular, responsiva y segura para reconocimiento de gestos de ambas manos (21 puntos por mano) con **MediaPipe Tasks Vision**, simulación local predeterminada, control seguro mediante máquina de estados determinista e integración con el backend existente **FastAPI + Amazon RDS + WSS** (`vehiculo_iot_api`) **sin modificar la aplicación `CONTROL`, el backend ni RDS, y sin conectar hardware**.

---

## 1. Arquitectura y Flujo de Datos

```mermaid
flowchart LR
    CAM["camera.js<br/>(getUserMedia solo local)"] --> HT["hand-tracker.js<br/>(MediaPipe HandLandmarker v0.10.14<br/>modo VIDEO · numHands: 2)"]
    HT --> GE["gesture-engine.js<br/>(Motor PURO sin DOM/red:<br/>vector 0→9, ángulos, pinza 4↔8,<br/>calibración, zona muerta, histéresis)"]
    GE --> CC["command-controller.js<br/>(FSM segura: desarmado, 250ms estable,<br/>200ms pérdida→STOP, prioridad puños/conflicto)"]
    CC -->|Simulación local| UI["ui.js<br/>(DOM sin innerHTML · consola acotada)"]
    CC -->|Envío real armado| API["api-client.js<br/>(Fetch HTTPS + timeout + Bearer)"]
    API -->|POST /api/control/movimiento| AWS["AWS EC2 FastAPI + RDS"]
    AWS -->|Broadcast WSS /ws/1| WS["ws-client.js<br/>(Reconexión acotada, filtro vehículo/evento)"]
    WS --> CC
    WS --> UI
    HT -->|Canvas 21 puntos espejo| UI
```

### Principios de separación de responsabilidades
- **Motor geométrico puro (`gesture-engine.js`):** recibe landmarks normalizados y devuelve una estructura de gesto/comando determinista sin tocar DOM ni red.
- **Árbitro determinista (`command-controller.js`):** inicia desarmado en modo `LOCAL`, exige confirmación estable (`250 ms`), activa `DETENER` tras pérdida/ambigüedad (`200 ms`), resuelve conflictos con `STOP` inmediato y desarma ante cualquier fallo sin reproducir comandos tras reconectar.
- **Trazabilidad en 4 capas independientes:** la interfaz distingue explícitamente **1) Estado del gesto**, **2) Comando solicitado**, **3) Aceptación HTTP** y **4) Último evento WSS recibido** (indicando que el evento WSS confirma difusión en red, **no** ejecución física sin hardware/watchdog).

---

## 2. Árbol de Archivos

```text
practica-5-1-cv-iot/
├── .gitignore                      # Exclusión de secretos (.env, *.pem), dependencias y archivos temporales
├── index.html                      # Interfaz pastel responsiva y accesible (Bootstrap 5.3 + mapa 21 landmarks)
├── favicon.svg                     # Icono vectorial pastel del laboratorio CV
├── vercel.json                     # Cabeceras de seguridad y Permissions-Policy para Vercel HTTPS
├── README.md                       # Documentación, contratos, pruebas, seguridad e integración futura
├── css/
│   └── styles.css                  # Estilos pastel con brillos/estrellas, contraste WCAG AA y consola acotada
├── js/
│   ├── config.js                   # Contratos reales HTTPS/WSS, catálogo oficial y MediaPipe fijado (sin secretos)
│   ├── camera.js                   # getUserMedia explícito, verificación de contexto seguro y liberación de tracks
│   ├── hand-tracker.js             # MediaPipe HandLandmarker v0.10.14 (WASM/modelo fijado), FPS cap y Canvas espejo
│   ├── gesture-engine.js           # Función pura evaluateGesturePure + GestureEngine (21 puntos, x/y/z, histéresis)
│   ├── command-controller.js       # FSM 5 estados (DESARMADO/LOCAL/ARMADO/ENVIANDO/ERROR), iniciar/detener/actualizar
│   ├── api-client.js               # Adaptador REST (GET consulta, POST /api/control/movimiento, Bearer sessionStorage)
│   ├── ws-client.js                # Cliente WSS con backoff exponencial acotado y filtro por vehículo/evento
│   ├── ui.js                       # Renderizado seguro (solo textContent/createElement, cero innerHTML remoto)
│   └── app.js                      # Orquestador principal + hooks de ciclo de vida (visibilitychange, pagehide)
└── tests/
    ├── test-runner.html            # Ejecutor de pruebas en navegador (16 pruebas unitarias/funcionales)
    ├── gesture-engine.test.js      # Pruebas de geometría sintética, mano invertida, ambigüedad y función pura
    └── command-controller.test.js  # Pruebas de FSM 5 estados, respuestas tardías tras STOP, pérdida, conflicto y WSS
```

---

## 3. Contratos Reales del Backend (Verificados)

Los contratos se tomaron directamente de `app/main.py`, `app/services/vehiculo_service.py`, `app/routers/auth.py` y `app/models/schemas.py` del backend existente (sin modificar backend ni RDS):

| Contrato | Valor / Ruta real |
|---|---|
| `API_BASE_URL` | `https://52.4.170.82:8000` (configurable en runtime vía HTTPS) |
| `WS_URL` | `wss://52.4.170.82:8000/ws/1` (respaldo `/ws`) |
| `VEHICLE_ID` | `1` (`Excavadora IoT`) |
| `SWAGGER_URL` | `https://52.4.170.82:8000/docs` (`/openapi.json`) |
| `API_HEALTH` | `GET /` (consulta de disponibilidad FastAPI) |
| `RDS_DIAGNOSTICO` | `GET /api/health/db` (`200` → Disponible, `503` → No disponible, inaccesible → **Sin verificar**) |
| Catálogo | `GET /api/vehiculos/1/comandos` (respaldo `GET /api/comandos?id_vehiculo=1`) |
| Autenticación | `POST /api/auth/login` (Bearer en `sessionStorage`), `POST /api/invitado/solicitar-prueba`, `POST /api/auth/logout` |
| Envío de comando | `POST /api/control/movimiento` (alias `POST /api/movimientos`) |
| JSON solicitud | `{ "id_vehiculo": 1, "id_comando": 1..13, "origen": "CV-LAB" }` (`origen` ≤ 30 chars) |
| JSON respuesta | `{ "evento": "MOVIMIENTO_INDIVIDUAL", "id_vehiculo": 1, "id_comando": ..., "comando": "...", "codigo_num": ..., "estado": { ... } }` |
| Eventos WSS | `CONEXION_ESTABLECIDA`, `MOVIMIENTO_INDIVIDUAL`, `ESTADO_ACTUALIZADO`, `DEMO_*`, `CLAXON`, `PING`, `ERROR_RBAC` |

---

## 4. Tabla de Gestos y Umbrales Ajustables

> **Nota metodológica:** La interfaz y el Canvas muestran por separado la **Lateralidad de MediaPipe** (`handednessScore`) y el **Score heurístico geométrico** (`heuristicScore`, indicador determinista basado en márgenes de ángulo/distancia, no probabilidad estadística).

| ID | Comando RDS | Mano | Postura / Criterio Geométrico | Umbral predeterminado (ajustable) |
|---|---|---|---|---|
| `01` | `ADELANTE` | Izquierda | Palma abierta arriba del centro calibrado (`0→9` vertical) | `ΔY ≥ +0.09` (salida `+0.06`) o escala `≥ 1.28` |
| `02` | `ATRAS` | Izquierda | Palma abierta abajo del centro calibrado o dedos hacia abajo | `ΔY ≤ -0.09` (salida `-0.06`) o `\|Δθ\| ≥ 135°` |
| `03` | `GIRAR_IZQUIERDA` | Izquierda | Vector `0→9` inclinado a la izquierda | `Δθ ≤ -22°` (histéresis salida `-15°`) |
| `04` | `GIRAR_DERECHA` | Izquierda | Vector `0→9` inclinado a la derecha | `Δθ ≥ +22°` (histéresis salida `+15°`) |
| `05` | `MOVER_IZQUIERDA` | Derecha | 3 dedos extendidos (índice + medio + anular) | Ángulo PIP `≥ 148°`, meñique/pulgar flexionados |
| `06` | `MOVER_DERECHA` | Derecha | 4 dedos largos extendidos (pulgar recogido) | 4 dedos PIP `≥ 148°`, pulgar flexionado |
| `07` | `SUBIR_BRAZO` | Derecha | 1 dedo extendido (solo índice) | Índice PIP `≥ 148°`, resto `≤ 125°` |
| `08` | `BAJAR_BRAZO` | Derecha | 2 dedos extendidos (índice + medio) | Índice+medio `≥ 148°`, resto `≤ 125°` |
| `09` | `LUZ_LED` | Derecha | Pinza pulgar (`4`) ↔ índice (`8`) normalizada + ≥2 dedos ext. (OK) | `dist(4,8)/palma ≤ 0.38` (salida `0.48`) |
| `10` | `ACTIVAR_SONIDO` | Derecha | Solo pulgar arriba (4 dedos recogidos) | `ΔY pulgar ≤ -0.18`, 4 dedos flexionados |
| `11` | `DESACTIVAR_SONIDO` | Derecha | Solo pulgar abajo (4 dedos recogidos) | `ΔY pulgar ≥ +0.18`, 4 dedos flexionados |
| `12` | `CONTROL_REMOTO` | Derecha | 5 dedos abiertos (palma derecha completa · velocidad) | 5 dedos extendidos (pulgar + 4 largos) |
| `13` | `DETENER` | Ambas | Ambos puños, puño individual, conflicto izq.+der., pérdida ≥200 ms o botón STOP | Prioridad inmediata (`0 ms`) |

---

## 5. Instalación y Ejecución Local

La cámara web (`getUserMedia`) requiere un **contexto seguro** (`http://localhost`, `http://127.0.0.1` o `https://`). Nunca abras `index.html` con `file:///`.

```bash
cd practica-5-1-cv-iot
python -m http.server 8088 --bind 127.0.0.1
```

1. Abre **http://127.0.0.1:8088/** en Chrome o Edge.
2. Para ejecutar la suite de pruebas unitarias (16 pruebas de geometría sintética, mano invertida, ambigüedad y FSM de 5 estados), abre **http://127.0.0.1:8088/tests/test-runner.html**.
3. Si tu backend AWS EC2 usa certificado autofirmado, abre primero `https://52.4.170.82:8000/docs`, acepta el certificado en la misma ventana y pulsa **Salud** + **WSS** en el Laboratorio CV.

---

## 6. Verificación con Cliente WSS Externo Independiente (Postman / Extensión)

1. Abre **Postman → New → WebSocket Request** (o una extensión WebSocket del navegador).
2. Conéctate a `wss://52.4.170.82:8000/ws/1` (si el certificado es autofirmado, desactiva *SSL certificate verification* en Settings de Postman).
3. Verifica la recepción inicial de `CONEXION_ESTABLECIDA` (`id_vehiculo: 1`).
4. En el Laboratorio CV:
   - Inicia sesión en **Acceso** (`POST /api/auth/login`).
   - Confirma los 3 indicadores: **API: En línea**, **WSS: En línea**, **RDS: Disponible**.
   - Cambia a **Envío real (REST+WSS)** y pulsa **Habilitar envío**.
   - Ejecuta cada gesto (o usa el panel **Simulador Funcional**) y comprueba:
     - En la app: Etapa 2 (`Comando solicitado`), Etapa 3 (`HTTP 200 ACEPTADO`), Etapa 4 (`MOVIMIENTO_INDIVIDUAL` correlacionado).
     - En Postman WSS: recepción del JSON `MOVIMIENTO_INDIVIDUAL` con el mismo `id_comando`, `comando`, `origen: "CV-LAB"` y `fecha_actualizacion`.
   - Prueba pérdida de manos (>200 ms), conflicto simultáneo y desconexión WSS: verifica emisión de `DETENER` (`id_comando: 13`) y desarme sin reproducción tras reconectar.

---

## 7. Despliegue en GitHub y Vercel (HTTPS)

1. Crea un repositorio nuevo en GitHub (por ejemplo `practica-5-1-cv-iot`) y sube el contenido de `practica-5-1-cv-iot/`:
   ```bash
   cd practica-5-1-cv-iot
   git remote add origin https://github.com/<tu-usuario>/practica-5-1-cv-iot.git
   git push -u origin main
   ```
2. En **Vercel**: *Add New Project* → importa el repositorio → Framework Preset: **Other** → Root Directory: `.` → **Deploy**.
3. Verifica que `vercel.json` aplique `Permissions-Policy: camera=(self)` y que el sitio sirva bajo `https://<tu-proyecto>.vercel.app`.
4. CORS en FastAPI (`app/main.py` ya autoriza `allow_origin_regex=r"https?://.*"` con `allow_credentials=True`). Si en producción restringes CORS, añade tu origen exacto `https://<tu-proyecto>.vercel.app` a `allow_origins`.

---

## 8. Checklist de Seguridad

- [x] Comunicación exclusiva HTTPS y WSS (rechaza HTTP/WS para hosts remotos).
- [x] Sin contraseñas, tokens privilegiados ni claves AWS/RDS en el código fuente.
- [x] Sin acceso directo a MySQL/RDS desde el cliente; toda consulta pasa por FastAPI.
- [x] Cero grabación o transmisión de video/imágenes (procesamiento 100 % local en MediaPipe WASM).
- [x] Cero uso de `innerHTML` con datos remotos o dinámicos (`textContent` / `createElement`).
- [x] Diagnóstico RDS honesto (`Sin verificar` si `/api/health/db` no responde).
- [x] Envío real bloqueado si API o WSS no están disponibles; inicio siempre desarmado y en simulación local.
- [x] Sin ocultamiento de errores ni simulación de éxito ante fallos HTTP/WSS.
- [x] Desarme automático y solicitud de `DETENER` al cerrar cámara, ocultar pestaña o perder canal; cero reproducción al reconectar.

---

## 9. Guía de Integración Futura con `CONTROL` (Sin Duplicar Lógica)

Para incorporar este laboratorio a la aplicación existente `frontend_control` en la siguiente fase:

1. **Copiar sin modificar los 3 módulos puros/CV** a `frontend_control/js/cv/`:
   - `camera.js`
   - `hand-tracker.js`
   - `gesture-engine.js`
   - `command-controller.js`
2. **Reutilizar los adaptadores existentes de `CONTROL`** en lugar de duplicar `api-client.js` o `ws-client.js`, invocando la función pura `evaluateGesturePure` y los métodos `iniciar / detener / actualizar` de `CommandController`:
   ```javascript
   import { evaluateGesturePure } from "./cv/gesture-engine.js";
   import { CommandController } from "./cv/command-controller.js";
   import { api } from "./api.js"; // Adaptador existente de CONTROL

   let hysteresisState = { prevLeftCommand: null, prevRightCommand: null };
   const cvController = new CommandController({
     sendRemoteCommand: ({ id_comando, codigo, nombre, origen }) =>
       api.enviarMovimiento({
         idVehiculo: 1,
         idComando: id_comando,
         codigo,
         nombre,
         origen,
       }),
     onStateChange: (snap) => { /* actualizar panel CV de CONTROL (DESARMADO/LOCAL/ARMADO/ENVIANDO/ERROR) */ },
   });

   // Selección exclusiva de fuente de control (Joystick vs CV): al cambiar de fuente siempre emitir STOP
   function switchControlSource(nextSource) {
     cvController.detener("Cambio de fuente de control");
     if (nextSource === "CV") cvController.iniciar();
   }
   ```
3. **Conectar el WebSocket existente de `CONTROL`** (`PlatformApp.handleWsMessage`) para reenviar cada payload entrante a `cvController.recordWsEvent(payload)` y sincronizar `cvController.setChannelHealth({ apiAvailable, wsAvailable })`.
4. **Exclusión mutua con Joystick / DEMO:** cuando `this.isDemoRunning` sea `true` en `CONTROL`, llamar a `cvController.failSafeDisarm("DEMO en curso", { tryRemoteStop: false })` para garantizar un único origen de control activo.

---

**Créditos:** Desarrollado por Brenda Joselyn Hernandez Perez · 2026.
