import { createCameraRayFromNDC, raycastClothMesh } from './interaction/MeshRaycaster';
import { ClothSolver } from './physics/ClothSolver';
import {
  DEFAULT_BACKDROP_CONFIG,
  DEFAULT_MATERIAL_CONFIG,
  DEFAULT_PHYSICS_CONFIG,
  FABRIC_PRESETS,
} from './presets';
import { projectPointToNDC, unprojectNDCToZPlane } from './render/math';
import { WebGL2Renderer } from './render/WebGL2Renderer';
import type {
  ClothMeshData,
  ClothPhysicsConfig,
  ClothRaycastHit,
  CurtainBackdropConfig,
  CurtainEngineOptions,
  CurtainMaterialConfig,
  CurtainMediaSource,
  EngineTelemetry,
  FabricPresetName,
  SourceOptions,
  Vec3,
} from './types';

interface ActivePointerState {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startTimeMs: number;
  hitWorldPos: Vec3;
  dragging: boolean;
}

const DRAG_THRESHOLD_PX = 6;
const CLICK_MAX_DURATION_MS = 280;
const GRAB_LIFT_Z = 0.08;
const GRAB_ARCH_LIFT_Z = 0.28;
const MAX_GRAB_Z = 0.45;
const PICK_HIT_RADIUS_NDC = 0.14;
const CLOTH_BASE_HEIGHT = 2.0;

/**
 * High-level facade combining the XPBD ClothSolver, WebGL2Renderer, media source
 * lifecycle, and built-in pointer grab/poke interaction.
 */
export class CurtainEngine {
  private readonly options: CurtainEngineOptions;
  private presetName: FabricPresetName;

  private canvas: HTMLCanvasElement | null = null;
  private ownsCanvas = false;
  private container: HTMLElement | null = null;

  private solver: ClothSolver | null = null;
  private renderer: WebGL2Renderer | null = null;
  private resizeObserver: ResizeObserver | null = null;

  private pendingSource: { source: CurtainMediaSource | null; options?: SourceOptions } | null =
    null;

  private rafId: number | null = null;
  private running = false;
  private lastFrameTimeMs = 0;

  private smoothedFps = 60;
  private smoothedPhysicsMs = 0;

  private activePointer: ActivePointerState | null = null;
  private lastHoverClient: { x: number; y: number; timeMs: number } | null = null;
  private lastCssWidth = 0;
  private lastCssHeight = 0;
  private lastDpr = 1;

  private readonly grabRadius: number;
  private readonly pokeRadius: number;
  private pokeStrength: number;
  private readonly enablePointerInteraction: boolean;
  private enableHoverWake: boolean;

  constructor(options: CurtainEngineOptions = {}) {
    this.options = options;
    this.presetName = options.preset ?? 'velvet';
    this.grabRadius = options.grabRadius ?? 0.18;
    this.pokeRadius = options.pokeRadius ?? 0.28;
    this.pokeStrength = options.pokeStrength ?? 3.4;
    this.enablePointerInteraction = options.enablePointerInteraction ?? true;
    this.enableHoverWake = options.enableHoverWake ?? true;

    if (options.canvas) {
      this.initializeWithCanvas(options.canvas, false);
    } else if (options.container) {
      this.mount(options.container);
    }
  }

  /**
   * Creates a full-bleed canvas inside the target container and starts the simulation loop.
   */
  public mount(container: HTMLElement): void {
    if (this.canvas) {
      this.destroy();
    }

    this.container = container;
    const canvas = document.createElement('canvas');
    canvas.style.display = 'block';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.touchAction = 'none';
    container.appendChild(canvas);

    this.initializeWithCanvas(canvas, true);
  }

  public start(): void {
    if (this.running || !this.solver || !this.renderer) return;
    this.running = true;
    this.lastFrameTimeMs = performance.now();
    this.rafId = requestAnimationFrame(this.tick);
  }

  public stop(): void {
    this.running = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  public destroy(): void {
    this.stop();
    this.detachPointerEvents();

    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    window.removeEventListener('resize', this.handleWindowResize);
    window.visualViewport?.removeEventListener('resize', this.handleWindowResize);

    if (this.renderer) {
      this.renderer.dispose();
      this.renderer = null;
    }

    if (this.canvas && this.ownsCanvas && this.canvas.parentElement) {
      this.canvas.parentElement.removeChild(this.canvas);
    }

    this.canvas = null;
    this.ownsCanvas = false;
    this.container = null;
    this.solver = null;
    this.activePointer = null;
    this.lastHoverClient = null;
  }

  public setSource(source: CurtainMediaSource | null, options?: SourceOptions): void {
    this.pendingSource = { source, options };
    this.renderer?.setSource(source, options);
  }

  public markSourceDirty(): void {
    this.renderer?.markSourceDirty();
  }

  public setPreset(presetName: FabricPresetName): void {
    const preset = FABRIC_PRESETS[presetName];
    if (!preset) return;
    this.presetName = presetName;

    if (this.solver) {
      this.solver.updateConfig({
        ...DEFAULT_PHYSICS_CONFIG,
        ...preset.physics,
      });
    }
    if (this.renderer) {
      this.renderer.updateMaterial({
        ...DEFAULT_MATERIAL_CONFIG,
        ...preset.material,
      });
    }
  }

  public updatePhysics(partial: Partial<ClothPhysicsConfig>): void {
    this.solver?.updateConfig(partial);
  }

  public updateMaterial(partial: Partial<CurtainMaterialConfig>): void {
    this.renderer?.updateMaterial(partial);
  }

  public updateBackdrop(partial: Partial<CurtainBackdropConfig>): void {
    this.renderer?.updateBackdrop(partial);
  }

  public getPhysicsConfig(): Readonly<ClothPhysicsConfig> | null {
    return this.solver ? this.solver.getConfig() : null;
  }

  public getMaterialConfig(): Readonly<CurtainMaterialConfig> | null {
    return this.renderer ? this.renderer.getMaterial() : null;
  }

  /**
   * Applies an inward (-Z) poke velocity impulse at a 3D world coordinate.
   */
  public poke(
    worldPoint: Vec3,
    strength = this.pokeStrength,
    radius = this.pokeRadius,
  ): void {
    this.solver?.applyImpulse(worldPoint, { x: 0, y: 0, z: -Math.abs(strength) }, radius);
  }

  /**
   * Applies an inward poke using normalized viewport coordinates (nx, ny) in [0, 1]^2.
   */
  public pokeAtNormalized(
    nx: number,
    ny: number,
    strength = this.pokeStrength,
    radius = this.pokeRadius,
  ): void {
    if (!this.renderer || !this.solver) return;
    const ndcX = nx * 2.0 - 1.0;
    const ndcY = 1.0 - ny * 2.0;
    const hit = this.pickFrontmostClothPoint(ndcX, ndcY);
    if (hit) {
      this.poke(hit, strength, radius);
      return;
    }
    const worldPoint = unprojectNDCToZPlane(
      this.renderer.getInverseViewProjMatrix(),
      ndcX,
      ndcY,
      0,
    );
    if (worldPoint) {
      this.poke(worldPoint, strength, radius);
    }
  }

  public setPokeStrength(strength: number): void {
    this.pokeStrength = Math.max(0.1, strength);
  }

  public setHoverWakeEnabled(enabled: boolean): void {
    this.enableHoverWake = enabled;
  }

  public applyImpulse(worldPoint: Vec3, impulse: Vec3, radius = this.pokeRadius): void {
    this.solver?.applyImpulse(worldPoint, impulse, radius);
  }

  /**
   * Casts a 3D ray from viewport client coordinates against the deformed cloth mesh
   * and returns the closest hit including reverse-mapped UVs.
   */
  public raycastClientPoint(clientX: number, clientY: number): ClothRaycastHit | null {
    const ndc = this.clientToNDC(clientX, clientY);
    if (!ndc) return null;
    return this.raycastNDC(ndc.x, ndc.y);
  }

  /**
   * Casts a 3D ray from Normalized Device Coordinates [-1, 1]^2 against the cloth mesh.
   */
  public raycastNDC(ndcX: number, ndcY: number): ClothRaycastHit | null {
    if (!this.renderer || !this.solver) return null;
    const ray = createCameraRayFromNDC(this.renderer.getInverseViewProjMatrix(), ndcX, ndcY);
    if (!ray) return null;
    return raycastClothMesh(this.solver.getMeshData(), ray.origin, ray.direction);
  }

  /**
   * Unprojects viewport client coordinates onto an arbitrary world Z plane (used for smooth 3D dragging).
   */
  public unprojectClientToZPlane(clientX: number, clientY: number, planeZ: number): Vec3 | null {
    if (!this.renderer) return null;
    const ndc = this.clientToNDC(clientX, clientY);
    if (!ndc) return null;
    return unprojectNDCToZPlane(this.renderer.getInverseViewProjMatrix(), ndc.x, ndc.y, planeZ);
  }

  public startGrab(worldPoint: Vec3, radius = this.grabRadius): boolean {
    return this.solver ? this.solver.startGrab(worldPoint, radius) : false;
  }

  public moveGrab(worldPoint: Vec3): void {
    this.solver?.moveGrab(worldPoint);
  }

  public releaseGrab(): void {
    this.solver?.releaseGrab();
  }

  public triggerGust(strength = 3.2): void {
    this.solver?.triggerGust(strength);
  }

  public reset(): void {
    this.solver?.reset();
  }

  public resize(): void {
    if (!this.canvas || !this.renderer || !this.solver) return;
    const rect = this.canvas.getBoundingClientRect();
    const cssWidth = Math.max(1, rect.width || this.container?.clientWidth || window.innerWidth);
    const cssHeight = Math.max(1, rect.height || this.container?.clientHeight || window.innerHeight);
    const dpr = window.devicePixelRatio || 1;

    this.lastCssWidth = cssWidth;
    this.lastCssHeight = cssHeight;
    this.lastDpr = dpr;

    const dims = this.renderer.resize(cssWidth, cssHeight, CLOTH_BASE_HEIGHT);
    this.solver.resize(dims.width, dims.height);
  }

  public getMeshData(): ClothMeshData | null {
    return this.solver ? this.solver.getMeshData() : null;
  }

  public getCanvas(): HTMLCanvasElement | null {
    return this.canvas;
  }

  public getTelemetry(): EngineTelemetry {
    const mesh = this.solver?.getMeshData();
    return {
      fps: Math.round(this.smoothedFps),
      physicsMs: Number(this.smoothedPhysicsMs.toFixed(2)),
      vertexCount: mesh?.vertexCount ?? 0,
      triangleCount: mesh?.triangleCount ?? 0,
      isGrabbing: this.solver?.isGrabbing() ?? false,
      preset: this.presetName,
    };
  }

  private initializeWithCanvas(canvas: HTMLCanvasElement, ownsCanvas: boolean): void {
    this.canvas = canvas;
    this.ownsCanvas = ownsCanvas;

    const preset = FABRIC_PRESETS[this.presetName];
    const mergedPhysics: Partial<ClothPhysicsConfig> = {
      ...DEFAULT_PHYSICS_CONFIG,
      ...preset.physics,
      ...(this.options.physics ?? {}),
    };
    const mergedMaterial: Partial<CurtainMaterialConfig> = {
      ...DEFAULT_MATERIAL_CONFIG,
      ...preset.material,
      ...(this.options.material ?? {}),
    };
    const mergedBackdrop: Partial<CurtainBackdropConfig> = {
      ...DEFAULT_BACKDROP_CONFIG,
      ...(this.options.backdrop ?? {}),
    };

    this.renderer = new WebGL2Renderer(canvas, {
      material: mergedMaterial,
      backdrop: mergedBackdrop,
      fovDegrees: this.options.fovDegrees ?? 40,
      fitScale: this.options.fitScale ?? 1.0,
    });

    const rect = canvas.getBoundingClientRect();
    const cssWidth = Math.max(1, rect.width || this.container?.clientWidth || window.innerWidth);
    const cssHeight = Math.max(1, rect.height || this.container?.clientHeight || window.innerHeight);
    this.lastCssWidth = cssWidth;
    this.lastCssHeight = cssHeight;
    this.lastDpr = window.devicePixelRatio || 1;
    const dims = this.renderer.resize(cssWidth, cssHeight, CLOTH_BASE_HEIGHT);

    this.solver = new ClothSolver(dims.width, dims.height, mergedPhysics);
    this.renderer.bindMeshTopology(this.solver.getMeshData());

    if (this.pendingSource) {
      this.renderer.setSource(this.pendingSource.source, this.pendingSource.options);
    }

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(this.container ?? canvas);
    }
    window.addEventListener('resize', this.handleWindowResize);
    window.visualViewport?.addEventListener('resize', this.handleWindowResize);

    if (this.enablePointerInteraction) {
      this.attachPointerEvents();
    }

    this.start();
  }

  private readonly tick = (nowMs: number): void => {
    if (!this.running || !this.solver || !this.renderer) return;

    // Synchronize viewport width/height/DPR per frame to guarantee zero-lag response when resizing windows.
    this.syncViewportSizeIfChanged();

    const rawDt = Math.max(0.001, (nowMs - this.lastFrameTimeMs) / 1000);
    this.lastFrameTimeMs = nowMs;

    const instantFps = 1 / rawDt;
    this.smoothedFps = this.smoothedFps * 0.9 + instantFps * 0.1;

    const physicsStart = performance.now();
    this.solver.step(rawDt);
    const physicsElapsed = performance.now() - physicsStart;
    this.smoothedPhysicsMs = this.smoothedPhysicsMs * 0.85 + physicsElapsed * 0.15;

    this.renderer.render(this.solver.getMeshData());

    this.rafId = requestAnimationFrame(this.tick);
  };

  private readonly handleWindowResize = (): void => {
    this.resize();
  };

  private syncViewportSizeIfChanged(): void {
    if (!this.canvas) return;
    const cssWidth = this.canvas.clientWidth || this.container?.clientWidth || window.innerWidth;
    const cssHeight = this.canvas.clientHeight || this.container?.clientHeight || window.innerHeight;
    const dpr = window.devicePixelRatio || 1;

    if (
      Math.abs(cssWidth - this.lastCssWidth) > 0.5 ||
      Math.abs(cssHeight - this.lastCssHeight) > 0.5 ||
      dpr !== this.lastDpr
    ) {
      this.resize();
    }
  }

  private attachPointerEvents(): void {
    if (!this.canvas) return;
    this.canvas.style.cursor = 'grab';
    this.canvas.addEventListener('pointerdown', this.handlePointerDown);
    this.canvas.addEventListener('pointermove', this.handlePointerMove);
    this.canvas.addEventListener('pointerup', this.handlePointerUp);
    this.canvas.addEventListener('pointercancel', this.handlePointerUp);
    this.canvas.addEventListener('pointerleave', this.handlePointerLeave);
  }

  private detachPointerEvents(): void {
    if (!this.canvas) return;
    this.canvas.removeEventListener('pointerdown', this.handlePointerDown);
    this.canvas.removeEventListener('pointermove', this.handlePointerMove);
    this.canvas.removeEventListener('pointerup', this.handlePointerUp);
    this.canvas.removeEventListener('pointercancel', this.handlePointerUp);
    this.canvas.removeEventListener('pointerleave', this.handlePointerLeave);
  }

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (!this.canvas || !this.renderer || !this.solver) return;
    if (event.button !== 0 && event.pointerType === 'mouse') return;

    const ndc = this.clientToNDC(event.clientX, event.clientY);
    if (!ndc) return;

    const hitPos = this.pickFrontmostClothPoint(ndc.x, ndc.y);
    if (!hitPos) return;

    this.canvas.setPointerCapture(event.pointerId);
    this.activePointer = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startTimeMs: performance.now(),
      hitWorldPos: hitPos,
      dragging: false,
    };
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    if (!this.canvas || !this.renderer || !this.solver) return;

    if (this.activePointer && this.activePointer.pointerId === event.pointerId) {
      const distPx = Math.hypot(
        event.clientX - this.activePointer.startClientX,
        event.clientY - this.activePointer.startClientY,
      );

      if (!this.activePointer.dragging && distPx >= DRAG_THRESHOLD_PX) {
        this.activePointer.dragging = true;
        this.solver.startGrab(this.activePointer.hitWorldPos, this.grabRadius);
        this.canvas.style.cursor = 'grabbing';
      }

      if (this.activePointer.dragging) {
        const ndc = this.clientToNDC(event.clientX, event.clientY);
        if (!ndc) return;
        // Dynamically arch the dragged cloth forward as peel distance grows to keep
        // folded layers cleanly separated from the resting sheet behind them.
        const viewportRef = Math.max(1, Math.min(this.lastCssWidth, this.lastCssHeight));
        const dragRatio = Math.min(1, distPx / (viewportRef * 0.45));
        const targetPlaneZ = Math.min(
          MAX_GRAB_Z,
          this.activePointer.hitWorldPos.z + GRAB_LIFT_Z + dragRatio * GRAB_ARCH_LIFT_Z,
        );
        const worldPos = unprojectNDCToZPlane(
          this.renderer.getInverseViewProjMatrix(),
          ndc.x,
          ndc.y,
          targetPlaneZ,
        );
        if (worldPos) {
          this.solver.moveGrab(worldPos);
        }
      }
      return;
    }

    // Subtle air-wake breeze ripple when sweeping the pointer rapidly over the curtain.
    if (this.enableHoverWake && event.buttons === 0) {
      const nowMs = performance.now();
      if (this.lastHoverClient) {
        const dtSec = Math.max(0.008, (nowMs - this.lastHoverClient.timeMs) / 1000);
        const dx = event.clientX - this.lastHoverClient.x;
        const dy = event.clientY - this.lastHoverClient.y;
        const speedPxPerSec = Math.hypot(dx, dy) / dtSec;

        if (speedPxPerSec > 260) {
          const ndc = this.clientToNDC(event.clientX, event.clientY);
          const hitPos = ndc ? this.pickFrontmostClothPoint(ndc.x, ndc.y) : null;
          if (hitPos) {
            const wakeScale = Math.min(1.0, (speedPxPerSec - 260) / 1800);
            const len = Math.hypot(dx, dy) || 1;
            this.solver.applyImpulse(
              hitPos,
              {
                x: (dx / len) * wakeScale * 0.45,
                y: -(dy / len) * wakeScale * 0.45,
                z: -wakeScale * 0.6,
              },
              this.pokeRadius * 0.85,
            );
          }
        }
      }
      this.lastHoverClient = { x: event.clientX, y: event.clientY, timeMs: nowMs };
    }
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    if (!this.activePointer || this.activePointer.pointerId !== event.pointerId) return;

    const state = this.activePointer;
    this.activePointer = null;

    if (this.canvas) {
      if (this.canvas.hasPointerCapture(event.pointerId)) {
        this.canvas.releasePointerCapture(event.pointerId);
      }
      this.canvas.style.cursor = 'grab';
    }

    if (state.dragging) {
      this.solver?.releaseGrab();
    } else if (performance.now() - state.startTimeMs <= CLICK_MAX_DURATION_MS) {
      this.poke(state.hitWorldPos);
    }
  };

  private readonly handlePointerLeave = (): void => {
    this.lastHoverClient = null;
  };

  private clientToNDC(clientX: number, clientY: number): { x: number; y: number } | null {
    if (!this.canvas) return null;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: ((clientX - rect.left) / rect.width) * 2.0 - 1.0,
      y: 1.0 - ((clientY - rect.top) / rect.height) * 2.0,
    };
  }

  /**
   * Projects cloth vertices into screen NDC space and selects the front-most vertex
   * within PICK_HIT_RADIUS_NDC so overlapping pleats always grab the nearest layer.
   */
  private pickFrontmostClothPoint(ndcX: number, ndcY: number): Vec3 | null {
    if (!this.solver || !this.renderer) return null;
    const mesh = this.solver.getMeshData();
    const viewProj = this.renderer.getViewProjMatrix();
    const pos = mesh.positions;

    let bestIndex = -1;
    let bestScore = Infinity;
    const hitRadiusSq = PICK_HIT_RADIUS_NDC * PICK_HIT_RADIUS_NDC;

    for (let i = 0; i < mesh.vertexCount; i++) {
      const i3 = i * 3;
      const proj = projectPointToNDC(viewProj, pos[i3], pos[i3 + 1], pos[i3 + 2]);
      if (!proj || proj.z < -1.0 || proj.z > 1.0) continue;

      const dx = proj.x - ndcX;
      const dy = proj.y - ndcY;
      const distSq = dx * dx + dy * dy;
      if (distSq > hitRadiusSq) continue;

      // Prefer vertices closer to the pointer while breaking overlaps toward smaller NDC z (closer to camera).
      const score = Math.sqrt(distSq) + proj.z * 0.08;
      if (score < bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }

    if (bestIndex === -1) return null;
    const b3 = bestIndex * 3;
    return {
      x: pos[b3],
      y: pos[b3 + 1],
      z: pos[b3 + 2],
    };
  }
}
