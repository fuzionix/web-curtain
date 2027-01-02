export type FabricPresetName = 'silk' | 'velvet' | 'sheer';

export type CurtainMediaSource =
  | HTMLImageElement
  | HTMLVideoElement
  | HTMLCanvasElement
  | ImageBitmap;

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Ray3D {
  origin: Vec3;
  direction: Vec3;
}

export interface ClothRaycastHit {
  worldPos: Vec3;
  u: number;
  v: number;
  distance: number;
  triangleIndex: number;
  frontFacing: boolean;
}

export interface ClothPhysicsConfig {
  /** Horizontal mesh subdivisions (vertices = cols + 1). */
  cols: number;
  /** Vertical mesh subdivisions (vertices = rows + 1). */
  rows: number;
  /** Number of XPBD sub-steps per animation frame. */
  substeps: number;
  /** Constraint projection iterations per sub-step. */
  iterations: number;
  /** Downward gravitational acceleration in world units / s^2. */
  gravity: number;
  /** Mass assigned to each free particle. */
  massPerParticle: number;
  /** XPBD compliance for structural (adjacent) distance constraints. */
  structuralCompliance: number;
  /** XPBD compliance for diagonal shear constraints. */
  shearCompliance: number;
  /** XPBD compliance for skip-one bending constraints (controls fold crispness). */
  bendingCompliance: number;
  /** Aerodynamic drag factor opposing motion perpendicular to cloth triangles. */
  airDrag: number;
  /** Per-substep global velocity damping factor (0..1, close to 1). */
  velocityDamping: number;
  /** Peak ambient wind acceleration magnitude. */
  windStrength: number;
  /** Spatial/temporal frequency multiplier for procedural wind turbulence. */
  windFrequency: number;
  /** Predominant wind flow vector (normalized internally). */
  windDirection: Vec3;
  /** Soft restoring spring stiffness used in Daily Flat mode to keep text readable. */
  dailyRestoreStiffness: number;
}

export interface CurtainMaterialConfig {
  /** Strength of Half-Lambert diffuse shading on folds (0 = flat, 1 = full). */
  shadingStrength: number;
  /** Depth of ambient occlusion inside inward folds (0..1). */
  foldAoStrength: number;
  /** Intensity of grazing-angle fabric rim/sheen highlight. */
  sheenStrength: number;
  /** Fresnel exponent controlling rim sheen sharpness. */
  sheenPower: number;
  /** RGB tint (0..1) of fabric grazing sheen. */
  sheenColor: [number, number, number];
  /** Brightness multiplier when viewing the reverse side of flipped cloth. */
  backfaceBrightness: number;
  /** Subtle RGB tint (0..1) blended onto the reverse side of the cloth. */
  backfaceTint: [number, number, number];
  /** Fabric alpha opacity (1.0 opaque, < 1.0 sheer/translucent). */
  opacity: number;
  /** World-space directional key light vector. */
  lightDirection: [number, number, number];
}

export interface CurtainBackdropConfig {
  /** Center RGB color (0..1) of the opaque stage backdrop behind the curtain. */
  centerColor: [number, number, number];
  /** Outer vignette RGB color (0..1) of the opaque stage backdrop. */
  edgeColor: [number, number, number];
}

export interface FabricPreset {
  name: FabricPresetName;
  label: string;
  description: string;
  physics: Partial<ClothPhysicsConfig>;
  material: Partial<CurtainMaterialConfig>;
}

export interface ClothMeshData {
  readonly cols: number;
  readonly rows: number;
  readonly width: number;
  readonly height: number;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly indices: Uint32Array;
}

export interface CurtainEngineOptions {
  /** Host element into which a full-size canvas will be created and mounted. */
  container?: HTMLElement;
  /** Existing canvas element to render into (takes precedence over container). */
  canvas?: HTMLCanvasElement;
  /** Initial fabric preset ('silk' | 'velvet' | 'sheer'). */
  preset?: FabricPresetName;
  /** Fraction of viewport height occupied by the resting cloth (default 1.0). */
  fitScale?: number;
  /** Vertical camera field of view in degrees (default 40). */
  fovDegrees?: number;
  /** Overrides for XPBD cloth physics parameters. */
  physics?: Partial<ClothPhysicsConfig>;
  /** Overrides for fabric shader parameters. */
  material?: Partial<CurtainMaterialConfig>;
  /** Overrides for stage backdrop colors. */
  backdrop?: Partial<CurtainBackdropConfig>;
  /** Whether to attach built-in mouse/touch grab & poke handlers (default true). */
  enablePointerInteraction?: boolean;
  /** Whether fast pointer motion disturbs the cloth with an air wake (default true). */
  enableHoverWake?: boolean;
  /** World-space Gaussian grab radius (default 0.18). */
  grabRadius?: number;
  /** World-space Gaussian poke radius (default 0.28). */
  pokeRadius?: number;
  /** World-space inward velocity impulse for click pokes (default 3.4). */
  pokeStrength?: number;
}

export interface SourceOptions {
  /**
   * When true, re-uploads canvas sources every rendered frame.
   * Video elements automatically track frames via requestVideoFrameCallback.
   */
  dynamic?: boolean;
}

export interface EngineTelemetry {
  fps: number;
  physicsMs: number;
  vertexCount: number;
  triangleCount: number;
  isGrabbing: boolean;
  preset: FabricPresetName;
}
