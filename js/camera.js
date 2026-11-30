/**
 * @file camera.js
 * Gestión segura y explícita de la cámara web local mediante MediaDevices.getUserMedia.
 *
 * GARANTÍAS DE PRIVACIDAD Y SEGURIDAD:
 * - No graba, no almacena ni transmite video o imágenes a ningún servidor.
 * - Solicita acceso únicamente por acción explícita del usuario y verifica contexto seguro (HTTPS/localhost).
 * - Libera todos los tracks de MediaStream y limpia `video.srcObject` al cerrar.
 * - Rastrea `video.currentTime` para procesar exclusivamente fotogramas nuevos.
 */

export class CameraManager {
  constructor(videoElement) {
    this.video = videoElement;
    this.stream = null;
    this.lastVideoTime = -1;
    this.active = false;
  }

  /**
   * Verifica soporte de navegador y contexto seguro (HTTPS o localhost).
   */
  checkSupport() {
    if (!window.isSecureContext) {
      return {
        ok: false,
        reason:
          "La cámara requiere contexto seguro (HTTPS o http://localhost). Abre el laboratorio desde HTTPS/Vercel o localhost.",
      };
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      return {
        ok: false,
        reason: "Este navegador no soporta navigator.mediaDevices.getUserMedia.",
      };
    }
    return { ok: true };
  }

  /**
   * Inicia la cámara frontal con permiso explícito del usuario (solo video, sin audio).
   */
  async start({ width = 960, height = 540, facingMode = "user" } = {}) {
    const support = this.checkSupport();
    if (!support.ok) {
      throw new Error(support.reason);
    }

    if (this.active && this.stream) {
      return this.getDimensions();
    }

    const constraints = {
      audio: false,
      video: {
        facingMode: { ideal: facingMode },
        width: { ideal: width },
        height: { ideal: height },
        frameRate: { ideal: 30, max: 30 },
      },
    };

    try {
      this.stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      if (err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError") {
        throw new Error("Permiso de cámara denegado por el usuario.");
      }
      if (err?.name === "NotFoundError" || err?.name === "DevicesNotFoundError") {
        throw new Error("No se encontró ninguna cámara disponible en este equipo.");
      }
      if (err?.name === "NotReadableError" || err?.name === "TrackStartError") {
        throw new Error("La cámara está ocupada por otra aplicación.");
      }
      throw new Error(`No se pudo iniciar la cámara: ${err?.message || err?.name || "Error desconocido"}`);
    }

    this.video.srcObject = this.stream;
    this.video.muted = true;
    this.video.playsInline = true;
    this.lastVideoTime = -1;

    await new Promise((resolve, reject) => {
      const onLoaded = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error("Error al cargar los metadatos del flujo de video."));
      };
      const cleanup = () => {
        this.video.removeEventListener("loadedmetadata", onLoaded);
        this.video.removeEventListener("error", onError);
      };
      this.video.addEventListener("loadedmetadata", onLoaded, { once: true });
      this.video.addEventListener("error", onError, { once: true });
    });

    await this.video.play();
    this.active = true;
    return this.getDimensions();
  }

  /**
   * Indica si el video está listo y cuenta con un fotograma nuevo aún no procesado.
   */
  hasNewFrame() {
    if (!this.active || !this.video) return false;
    if (this.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return false;
    if (this.video.videoWidth === 0 || this.video.videoHeight === 0) return false;
    const current = this.video.currentTime;
    if (current === this.lastVideoTime) return false;
    this.lastVideoTime = current;
    return true;
  }

  getDimensions() {
    return {
      width: this.video?.videoWidth || 0,
      height: this.video?.videoHeight || 0,
    };
  }

  isRunning() {
    return Boolean(this.active && this.stream);
  }

  /**
   * Detiene todos los tracks activos y libera completamente la cámara.
   */
  stop() {
    this.active = false;
    this.lastVideoTime = -1;
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Track ya detenido
        }
      }
      this.stream = null;
    }
    if (this.video) {
      try {
        this.video.pause();
      } catch {
        // Video ya pausado
      }
      this.video.srcObject = null;
    }
  }
}
