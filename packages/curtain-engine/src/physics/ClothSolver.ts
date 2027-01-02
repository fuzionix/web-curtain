import { DEFAULT_PHYSICS_CONFIG } from '../presets';
import type { ClothMeshData, ClothPhysicsConfig, Vec3 } from '../types';
import {
  applyAerodynamicAndWindForces,
  applyGaussianImpulse,
  fillVertexWindField,
} from './Forces';

interface GrabEntry {
  index: number;
  weight: number;
  offsetX: number;
  offsetY: number;
  offsetZ: number;
}

const MAX_FRAME_DT = 1 / 30;
const MAX_PARTICLE_SPEED = 10.0;
const GRAB_TRACKING_STIFFNESS = 52.0;
const SELF_COLLISION_THICKNESS_RATIO = 0.65;
const MIN_SELF_COLLISION_THICKNESS = 0.012;
const SELF_COLLISION_FRICTION = 0.08;
const GRAB_RESTORE_SCALE = 0.15;

function nextPowerOfTwo(value: number): number {
  let n = 1;
  while (n < value) {
    n <<= 1;
  }
  return n;
}

/**
 * Extended Position Based Dynamics (XPBD) cloth solver with flat Float32Array
 * storage, sub-stepping, aerodynamic drag, and pinned top-edge flat restoration.
 */
export class ClothSolver {
  private config: ClothPhysicsConfig;
  private width: number;
  private height: number;

  private readonly cols: number;
  private readonly rows: number;
  private readonly vertexCount: number;

  private readonly positions: Float32Array;
  private readonly prevPositions: Float32Array;
  private readonly restPositions: Float32Array;
  private readonly velocities: Float32Array;
  private readonly invMass: Float32Array;
  private readonly uvs: Float32Array;
  private readonly normals: Float32Array;
  private readonly vertexWindGusts: Float32Array;
  private readonly indices: Uint32Array;

  // Flat typed-array constraint buffers grouped by type for zero-GC sub-stepping.
  private readonly structuralA: Int32Array;
  private readonly structuralB: Int32Array;
  private readonly structuralRest: Float32Array;
  private readonly structuralLambda: Float32Array;

  private readonly shearA: Int32Array;
  private readonly shearB: Int32Array;
  private readonly shearRest: Float32Array;
  private readonly shearLambda: Float32Array;

  private readonly bendingA: Int32Array;
  private readonly bendingB: Int32Array;
  private readonly bendingRest: Float32Array;
  private readonly bendingLambda: Float32Array;

  // Pre-allocated spatial hash buffers for zero-GC O(N) cloth self-collision.
  private readonly hashTableSize: number;
  private readonly hashTableMask: number;
  private readonly hashCellStart: Int32Array;
  private readonly hashEntries: Int32Array;
  private readonly particleHash: Int32Array;
  private readonly activeCollisionMask: Uint8Array;
  private readonly activeCollisionIndices: Int32Array;
  private readonly particleGridX: Int32Array;
  private readonly particleGridY: Int32Array;
  private collisionThickness = MIN_SELF_COLLISION_THICKNESS;
  private minGridSpacing = MIN_SELF_COLLISION_THICKNESS;

  private referenceTriangleArea = 0;
  private elapsedTime = 0;

  private activeGrab: GrabEntry[] = [];
  private grabTarget: Vec3 = { x: 0, y: 0, z: 0 };

  constructor(width: number, height: number, config: Partial<ClothPhysicsConfig> = {}) {
    this.config = {
      ...DEFAULT_PHYSICS_CONFIG,
      ...config,
      windDirection: {
        ...DEFAULT_PHYSICS_CONFIG.windDirection,
        ...(config.windDirection ?? {}),
      },
    };
    this.width = Math.max(0.2, width);
    this.height = Math.max(0.2, height);
    this.cols = Math.max(4, Math.floor(this.config.cols));
    this.rows = Math.max(4, Math.floor(this.config.rows));
    this.config.cols = this.cols;
    this.config.rows = this.rows;

    const vertsX = this.cols + 1;
    const vertsY = this.rows + 1;
    this.vertexCount = vertsX * vertsY;

    this.positions = new Float32Array(this.vertexCount * 3);
    this.prevPositions = new Float32Array(this.vertexCount * 3);
    this.restPositions = new Float32Array(this.vertexCount * 3);
    this.velocities = new Float32Array(this.vertexCount * 3);
    this.invMass = new Float32Array(this.vertexCount);
    this.uvs = new Float32Array(this.vertexCount * 2);
    this.normals = new Float32Array(this.vertexCount * 3);
    this.vertexWindGusts = new Float32Array(this.vertexCount);

    this.indices = this.buildTriangleIndices();

    // Allocate distance constraint arrays once; rest lengths update cleanly on resize.
    const structuralCount = this.cols * vertsY + vertsX * this.rows;
    this.structuralA = new Int32Array(structuralCount);
    this.structuralB = new Int32Array(structuralCount);
    this.structuralRest = new Float32Array(structuralCount);
    this.structuralLambda = new Float32Array(structuralCount);

    const shearCount = this.cols * this.rows * 2;
    this.shearA = new Int32Array(shearCount);
    this.shearB = new Int32Array(shearCount);
    this.shearRest = new Float32Array(shearCount);
    this.shearLambda = new Float32Array(shearCount);

    const bendingCount = Math.max(0, this.cols - 1) * vertsY + vertsX * Math.max(0, this.rows - 1);
    this.bendingA = new Int32Array(bendingCount);
    this.bendingB = new Int32Array(bendingCount);
    this.bendingRest = new Float32Array(bendingCount);
    this.bendingLambda = new Float32Array(bendingCount);

    this.hashTableSize = nextPowerOfTwo(Math.max(64, this.vertexCount * 2));
    this.hashTableMask = this.hashTableSize - 1;
    this.hashCellStart = new Int32Array(this.hashTableSize + 1);
    this.hashEntries = new Int32Array(this.vertexCount);
    this.particleHash = new Int32Array(this.vertexCount);
    this.activeCollisionMask = new Uint8Array(this.vertexCount);
    this.activeCollisionIndices = new Int32Array(this.vertexCount);
    this.particleGridX = new Int32Array(this.vertexCount);
    this.particleGridY = new Int32Array(this.vertexCount);

    this.initGridGeometry();
    this.updateCollisionThickness();
    this.initConstraintTopology();
    this.updateConstraintRestLengths();
    this.rebuildPinsAndMasses();
    this.computeNormals();
  }

  public getConfig(): Readonly<ClothPhysicsConfig> {
    return this.config;
  }

  public updateConfig(partial: Partial<ClothPhysicsConfig>): void {
    const prevMass = this.config.massPerParticle;

    this.config = {
      ...this.config,
      ...partial,
      cols: this.cols,
      rows: this.rows,
      windDirection: partial.windDirection
        ? { ...partial.windDirection }
        : this.config.windDirection,
    };

    if (this.config.massPerParticle !== prevMass) {
      this.rebuildPinsAndMasses();
    }
  }

  /**
   * Resizes the cloth's rest dimensions while preserving relative deformation
   * so viewport resizes do not jolt the curtain.
   */
  public resize(newWidth: number, newHeight: number): void {
    const safeW = Math.max(0.2, newWidth);
    const safeH = Math.max(0.2, newHeight);
    const scaleX = safeW / this.width;
    const scaleY = safeH / this.height;

    this.width = safeW;
    this.height = safeH;

    for (let i = 0; i < this.vertexCount; i++) {
      const i3 = i * 3;
      this.restPositions[i3] *= scaleX;
      this.restPositions[i3 + 1] *= scaleY;
      this.positions[i3] *= scaleX;
      this.positions[i3 + 1] *= scaleY;
      this.prevPositions[i3] *= scaleX;
      this.prevPositions[i3 + 1] *= scaleY;
    }

    this.referenceTriangleArea = (this.width / this.cols) * (this.height / this.rows) * 0.5;
    this.updateCollisionThickness();
    this.updateConstraintRestLengths();
    this.computeNormals();
  }

  /**
   * Resets all particles to a calm, flat resting state.
   */
  public reset(): void {
    this.positions.set(this.restPositions);
    this.prevPositions.set(this.restPositions);
    this.velocities.fill(0);
    this.activeGrab = [];
    this.computeNormals();
  }

  /**
   * Starts a Gaussian-weighted finger grab around a world-space point.
   */
  public startGrab(worldPoint: Vec3, radius: number): boolean {
    this.activeGrab = [];
    this.grabTarget = { ...worldPoint };

    const safeRadius = Math.max(0.05, radius);
    const radiusSq = safeRadius * safeRadius;
    const invTwoSigmaSq = 1.0 / (2.0 * (safeRadius * 0.5) * (safeRadius * 0.5));

    let nearestIndex = -1;
    let nearestDistSq = Infinity;

    for (let i = 0; i < this.vertexCount; i++) {
      if (this.invMass[i] === 0) continue;

      const i3 = i * 3;
      const dx = this.positions[i3] - worldPoint.x;
      const dy = this.positions[i3 + 1] - worldPoint.y;
      const dz = this.positions[i3 + 2] - worldPoint.z;
      const distSq = dx * dx + dy * dy + dz * dz;

      if (distSq < nearestDistSq) {
        nearestDistSq = distSq;
        nearestIndex = i;
      }

      if (distSq <= radiusSq) {
        this.activeGrab.push({
          index: i,
          weight: Math.exp(-distSq * invTwoSigmaSq),
          offsetX: dx,
          offsetY: dy,
          offsetZ: dz,
        });
      }
    }

    if (this.activeGrab.length === 0 && nearestIndex !== -1) {
      const i3 = nearestIndex * 3;
      this.activeGrab.push({
        index: nearestIndex,
        weight: 1.0,
        offsetX: this.positions[i3] - worldPoint.x,
        offsetY: this.positions[i3 + 1] - worldPoint.y,
        offsetZ: this.positions[i3 + 2] - worldPoint.z,
      });
    }

    return this.activeGrab.length > 0;
  }

  public moveGrab(worldPoint: Vec3): void {
    this.grabTarget = { ...worldPoint };
  }

  public releaseGrab(): void {
    this.activeGrab = [];
  }

  public isGrabbing(): boolean {
    return this.activeGrab.length > 0;
  }

  /**
   * Delivers a localized velocity impulse (inward poke or pointer air wake).
   */
  public applyImpulse(worldPoint: Vec3, impulse: Vec3, radius: number): void {
    applyGaussianImpulse(
      this.positions,
      this.velocities,
      this.invMass,
      worldPoint,
      impulse,
      radius,
    );
  }

  /**
   * Triggers a dramatic gust across the curtain to showcase cloth wave dynamics.
   */
  public triggerGust(strength = 3.2): void {
    const dir = this.config.windDirection;
    const len = Math.hypot(dir.x, dir.y, dir.z) || 1.0;
    const gx = (dir.x / len) * strength;
    const gy = (dir.y / len) * strength * 0.4;
    const gz = (dir.z / len) * strength;

    for (let i = 0; i < this.vertexCount; i++) {
      if (this.invMass[i] === 0) continue;
      const i3 = i * 3;
      const u = this.uvs[i * 2];
      const v = this.uvs[i * 2 + 1];
      // Stronger billow toward the free lower edge of the curtain.
      const hangFactor = 0.25 + 0.75 * v;
      const wave = 0.65 + 0.35 * Math.sin(u * Math.PI * 2.5 + this.elapsedTime * 2.0);
      const scale = hangFactor * wave;
      this.velocities[i3] += gx * scale;
      this.velocities[i3 + 1] += gy * scale;
      this.velocities[i3 + 2] += gz * scale;
    }
  }

  /**
   * Advances the XPBD cloth simulation by one frame and updates smooth vertex normals.
   */
  public step(frameDt: number): void {
    const clampedDt = Math.min(Math.max(frameDt, 1e-4), MAX_FRAME_DT);
    const substeps = Math.max(1, Math.floor(this.config.substeps));
    const iterations = Math.max(1, Math.floor(this.config.iterations));
    const subDt = clampedDt / substeps;

    const gravity = this.config.gravity * 0.15;
    const damping = this.config.velocityDamping;
    const restoreStiffness = this.config.dailyRestoreStiffness;

    // Sample procedural wind turbulence once per frame per vertex instead of repeating inside every substep.
    if (this.config.windStrength > 0) {
      fillVertexWindField(
        this.positions,
        this.vertexCount,
        this.elapsedTime,
        this.config.windFrequency,
        this.vertexWindGusts,
      );
    }

    for (let s = 0; s < substeps; s++) {
      this.elapsedTime += subDt;

      // 1. Apply external forces (aerodynamic drag + procedural wind).
      applyAerodynamicAndWindForces(
        this.positions,
        this.velocities,
        this.invMass,
        this.indices,
        this.referenceTriangleArea,
        this.config,
        this.vertexWindGusts,
        subDt,
      );

      // 2. Symplectic Euler prediction & save previous positions for XPBD velocity derivation.
      const effectiveRestore =
        this.activeGrab.length > 0 ? restoreStiffness * GRAB_RESTORE_SCALE : restoreStiffness;
      let maxRestOffsetSq = 0;

      for (let i = 0; i < this.vertexCount; i++) {
        const i3 = i * 3;
        const px = this.positions[i3];
        const py = this.positions[i3 + 1];
        const pz = this.positions[i3 + 2];

        this.prevPositions[i3] = px;
        this.prevPositions[i3 + 1] = py;
        this.prevPositions[i3 + 2] = pz;

        if (this.invMass[i] === 0) continue;

        let vx = this.velocities[i3] * damping;
        let vy = this.velocities[i3 + 1] * damping;
        let vz = this.velocities[i3 + 2] * damping;

        vy -= gravity * subDt;

        const rx = this.restPositions[i3] - px;
        const ry = this.restPositions[i3 + 1] - py;
        const rz = this.restPositions[i3 + 2] - pz;
        const xyDispSq = rx * rx + ry * ry;
        const dispSq = xyDispSq + rz * rz;
        if (dispSq > maxRestOffsetSq) {
          maxRestOffsetSq = dispSq;
        }

        if (effectiveRestore > 0) {
          // Attenuate Z restoration when heavily folded in XY so peeled cloth unfolds
          // sideways instead of being pulled straight through the underlying sheet.
          const zRestoreScale = 1.0 / (1.0 + xyDispSq * 4.0);
          vx += rx * effectiveRestore * subDt;
          vy += ry * effectiveRestore * subDt;
          vz += rz * effectiveRestore * zRestoreScale * subDt;
        }

        // Clamp speed to guarantee numerical stability under extreme pointer flings.
        const speedSq = vx * vx + vy * vy + vz * vz;
        if (speedSq > MAX_PARTICLE_SPEED * MAX_PARTICLE_SPEED) {
          const scale = MAX_PARTICLE_SPEED / Math.sqrt(speedSq);
          vx *= scale;
          vy *= scale;
          vz *= scale;
        }

        this.positions[i3] = px + vx * subDt;
        this.positions[i3 + 1] = py + vy * subDt;
        this.positions[i3 + 2] = pz + vz * subDt;
      }

      // 3. Reset XPBD Lagrange multipliers at the start of each substep.
      this.structuralLambda.fill(0);
      this.shearLambda.fill(0);
      this.bendingLambda.fill(0);

      // 4. Iteratively project distance and grab constraints.
      const invSubDtSq = 1.0 / (subDt * subDt);
      const alphaStructural = this.config.structuralCompliance * invSubDtSq;
      const alphaShear = this.config.shearCompliance * invSubDtSq;
      const alphaBending = this.config.bendingCompliance * invSubDtSq;

      for (let iter = 0; iter < iterations; iter++) {
        this.applyGrabProjection(subDt);

        this.solveDistanceConstraintGroup(
          this.structuralA,
          this.structuralB,
          this.structuralRest,
          this.structuralLambda,
          alphaStructural,
        );
        this.solveDistanceConstraintGroup(
          this.shearA,
          this.shearB,
          this.shearRest,
          this.shearLambda,
          alphaShear,
        );
        this.solveDistanceConstraintGroup(
          this.bendingA,
          this.bendingB,
          this.bendingRest,
          this.bendingLambda,
          alphaBending,
        );
      }

      // 5. Enforce cloth thickness via spatial-hash self-collision when deformed enough to overlap.
      // Run every other substep (always including the final substep) to halve cost while
      // guaranteeing non-penetration at render time.
      const earlyOutThreshold = this.minGridSpacing * 0.5;
      const shouldSolveSelfCollision =
        (s & 1) === 1 || s === substeps - 1;
      if (
        shouldSolveSelfCollision &&
        (this.activeGrab.length > 0 || maxRestOffsetSq > earlyOutThreshold * earlyOutThreshold)
      ) {
        this.solveSelfCollisions(earlyOutThreshold * earlyOutThreshold);
      }

      // 6. Derive updated velocities from projected XPBD positions.
      const invSubDt = 1.0 / subDt;
      for (let i = 0; i < this.vertexCount; i++) {
        const i3 = i * 3;
        if (this.invMass[i] === 0) {
          this.velocities[i3] = 0;
          this.velocities[i3 + 1] = 0;
          this.velocities[i3 + 2] = 0;
          continue;
        }

        this.velocities[i3] = (this.positions[i3] - this.prevPositions[i3]) * invSubDt;
        this.velocities[i3 + 1] = (this.positions[i3 + 1] - this.prevPositions[i3 + 1]) * invSubDt;
        this.velocities[i3 + 2] = (this.positions[i3 + 2] - this.prevPositions[i3 + 2]) * invSubDt;
      }
    }

    this.computeNormals();
  }

  /**
   * Computes smooth per-vertex normals via central differences of grid neighbors.
   * Front-facing rest normals point along +Z toward the camera.
   */
  public computeNormals(): void {
    const vertsX = this.cols + 1;
    const vertsY = this.rows + 1;

    for (let iy = 0; iy < vertsY; iy++) {
      const yPrev = iy > 0 ? iy - 1 : iy;
      const yNext = iy < this.rows ? iy + 1 : iy;

      for (let ix = 0; ix < vertsX; ix++) {
        const xPrev = ix > 0 ? ix - 1 : ix;
        const xNext = ix < this.cols ? ix + 1 : ix;

        const left = (iy * vertsX + xPrev) * 3;
        const right = (iy * vertsX + xNext) * 3;
        const up = (yPrev * vertsX + ix) * 3;
        const down = (yNext * vertsX + ix) * 3;

        // Tangent along +X (left -> right) and tangent along +Y (down -> up).
        // (+X) x (+Y) = +Z, pointing toward the camera on the front face.
        const tx = this.positions[right] - this.positions[left];
        const ty = this.positions[right + 1] - this.positions[left + 1];
        const tz = this.positions[right + 2] - this.positions[left + 2];

        const bx = this.positions[up] - this.positions[down];
        const by = this.positions[up + 1] - this.positions[down + 1];
        const bz = this.positions[up + 2] - this.positions[down + 2];

        const nx = ty * bz - tz * by;
        const ny = tz * bx - tx * bz;
        const nz = tx * by - ty * bx;

        const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
        const out = (iy * vertsX + ix) * 3;
        if (len > 1e-7) {
          const invLen = 1.0 / len;
          this.normals[out] = nx * invLen;
          this.normals[out + 1] = ny * invLen;
          this.normals[out + 2] = nz * invLen;
        } else {
          this.normals[out] = 0;
          this.normals[out + 1] = 0;
          this.normals[out + 2] = 1;
        }
      }
    }
  }

  public getMeshData(): ClothMeshData {
    return {
      cols: this.cols,
      rows: this.rows,
      width: this.width,
      height: this.height,
      vertexCount: this.vertexCount,
      triangleCount: this.indices.length / 3,
      positions: this.positions,
      normals: this.normals,
      uvs: this.uvs,
      indices: this.indices,
    };
  }

  private buildTriangleIndices(): Uint32Array {
    const vertsX = this.cols + 1;
    const indices = new Uint32Array(this.cols * this.rows * 6);
    let ptr = 0;

    for (let iy = 0; iy < this.rows; iy++) {
      for (let ix = 0; ix < this.cols; ix++) {
        const tl = iy * vertsX + ix;
        const tr = tl + 1;
        const bl = tl + vertsX;
        const br = bl + 1;

        // Alternate quad split diagonals in a checkerboard pattern to reduce
        // directional fold artifacts while keeping counter-clockwise +Z winding.
        if ((ix + iy) % 2 === 0) {
          indices[ptr++] = tl;
          indices[ptr++] = bl;
          indices[ptr++] = br;

          indices[ptr++] = tl;
          indices[ptr++] = br;
          indices[ptr++] = tr;
        } else {
          indices[ptr++] = tl;
          indices[ptr++] = bl;
          indices[ptr++] = tr;

          indices[ptr++] = tr;
          indices[ptr++] = bl;
          indices[ptr++] = br;
        }
      }
    }

    return indices;
  }

  private initGridGeometry(): void {
    const vertsX = this.cols + 1;
    const vertsY = this.rows + 1;
    const halfW = this.width * 0.5;
    const halfH = this.height * 0.5;

    for (let iy = 0; iy < vertsY; iy++) {
      const v = iy / this.rows;
      const y = halfH - v * this.height;

      for (let ix = 0; ix < vertsX; ix++) {
        const u = ix / this.cols;
        const x = -halfW + u * this.width;
        const idx = iy * vertsX + ix;
        const i3 = idx * 3;
        const i2 = idx * 2;

        this.restPositions[i3] = x;
        this.restPositions[i3 + 1] = y;
        this.restPositions[i3 + 2] = 0;

        this.positions[i3] = x;
        this.positions[i3 + 1] = y;
        this.positions[i3 + 2] = 0;

        this.prevPositions[i3] = x;
        this.prevPositions[i3 + 1] = y;
        this.prevPositions[i3 + 2] = 0;

        this.uvs[i2] = u;
        this.uvs[i2 + 1] = v;

        this.particleGridX[idx] = ix;
        this.particleGridY[idx] = iy;
      }
    }

    this.referenceTriangleArea = (this.width / this.cols) * (this.height / this.rows) * 0.5;
  }

  private updateCollisionThickness(): void {
    const dx = this.width / this.cols;
    const dy = this.height / this.rows;
    this.minGridSpacing = Math.min(dx, dy);
    this.collisionThickness = Math.max(
      MIN_SELF_COLLISION_THICKNESS,
      this.minGridSpacing * SELF_COLLISION_THICKNESS_RATIO,
    );
  }

  private initConstraintTopology(): void {
    const vertsX = this.cols + 1;
    const vertsY = this.rows + 1;

    // 1. Structural constraints (horizontal & vertical neighbors).
    let sPtr = 0;
    for (let iy = 0; iy < vertsY; iy++) {
      for (let ix = 0; ix < vertsX; ix++) {
        const idx = iy * vertsX + ix;
        if (ix < this.cols) {
          this.structuralA[sPtr] = idx;
          this.structuralB[sPtr] = idx + 1;
          sPtr++;
        }
        if (iy < this.rows) {
          this.structuralA[sPtr] = idx;
          this.structuralB[sPtr] = idx + vertsX;
          sPtr++;
        }
      }
    }

    // 2. Shear constraints (both diagonals per quad).
    let shPtr = 0;
    for (let iy = 0; iy < this.rows; iy++) {
      for (let ix = 0; ix < this.cols; ix++) {
        const tl = iy * vertsX + ix;
        const tr = tl + 1;
        const bl = tl + vertsX;
        const br = bl + 1;

        this.shearA[shPtr] = tl;
        this.shearB[shPtr] = br;
        shPtr++;

        this.shearA[shPtr] = tr;
        this.shearB[shPtr] = bl;
        shPtr++;
      }
    }

    // 3. Bending constraints (skip-one horizontal & vertical pairs).
    let bPtr = 0;
    for (let iy = 0; iy < vertsY; iy++) {
      for (let ix = 0; ix < vertsX; ix++) {
        const idx = iy * vertsX + ix;
        if (ix + 2 <= this.cols) {
          this.bendingA[bPtr] = idx;
          this.bendingB[bPtr] = idx + 2;
          bPtr++;
        }
        if (iy + 2 <= this.rows) {
          this.bendingA[bPtr] = idx;
          this.bendingB[bPtr] = idx + vertsX * 2;
          bPtr++;
        }
      }
    }
  }

  private updateConstraintRestLengths(): void {
    this.computeRestLengthsForGroup(this.structuralA, this.structuralB, this.structuralRest);
    this.computeRestLengthsForGroup(this.shearA, this.shearB, this.shearRest);
    this.computeRestLengthsForGroup(this.bendingA, this.bendingB, this.bendingRest);
  }

  private computeRestLengthsForGroup(
    groupA: Int32Array,
    groupB: Int32Array,
    restOut: Float32Array,
  ): void {
    for (let i = 0; i < groupA.length; i++) {
      const a3 = groupA[i] * 3;
      const b3 = groupB[i] * 3;
      const dx = this.restPositions[a3] - this.restPositions[b3];
      const dy = this.restPositions[a3 + 1] - this.restPositions[b3 + 1];
      const dz = this.restPositions[a3 + 2] - this.restPositions[b3 + 2];
      restOut[i] = Math.hypot(dx, dy, dz);
    }
  }

  private rebuildPinsAndMasses(): void {
    const baseInvMass = 1.0 / Math.max(0.005, this.config.massPerParticle);
    this.invMass.fill(baseInvMass);

    // Pin the entire top edge so the viewport stays anchored and jitter-free.
    const vertsX = this.cols + 1;
    for (let ix = 0; ix < vertsX; ix++) {
      this.invMass[ix] = 0;
    }
  }

  private solveDistanceConstraintGroup(
    groupA: Int32Array,
    groupB: Int32Array,
    restLens: Float32Array,
    lambdas: Float32Array,
    alpha: number,
  ): void {
    const count = groupA.length;
    const pos = this.positions;
    const invM = this.invMass;

    for (let c = 0; c < count; c++) {
      const i1 = groupA[c];
      const i2 = groupB[c];
      const w1 = invM[i1];
      const w2 = invM[i2];
      const wSum = w1 + w2;
      if (wSum === 0) continue;

      const p1 = i1 * 3;
      const p2 = i2 * 3;

      const dx = pos[p1] - pos[p2];
      const dy = pos[p1 + 1] - pos[p2 + 1];
      const dz = pos[p1 + 2] - pos[p2 + 2];
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dist < 1e-6) continue;

      const constraint = dist - restLens[c];
      const dLambda = (-constraint - alpha * lambdas[c]) / (wSum + alpha);
      lambdas[c] += dLambda;

      const invDist = 1.0 / dist;
      const nx = dx * invDist;
      const ny = dy * invDist;
      const nz = dz * invDist;

      if (w1 > 0) {
        const corr1 = dLambda * w1;
        pos[p1] += nx * corr1;
        pos[p1 + 1] += ny * corr1;
        pos[p1 + 2] += nz * corr1;
      }
      if (w2 > 0) {
        const corr2 = dLambda * w2;
        pos[p2] -= nx * corr2;
        pos[p2 + 1] -= ny * corr2;
        pos[p2 + 2] -= nz * corr2;
      }
    }
  }

  private applyGrabProjection(subDt: number): void {
    if (this.activeGrab.length === 0) return;

    const blendBase = 1.0 - Math.exp(-GRAB_TRACKING_STIFFNESS * subDt);
    const tx = this.grabTarget.x;
    const ty = this.grabTarget.y;
    const tz = this.grabTarget.z;

    for (let g = 0; g < this.activeGrab.length; g++) {
      const entry = this.activeGrab[g];
      if (this.invMass[entry.index] === 0) continue;

      const i3 = entry.index * 3;
      // Square the Gaussian weight so the grab center tracks tightly while the outer halo
      // stays supple enough to bend around folds without forcing rigid self-intersections.
      const alpha = blendBase * entry.weight * entry.weight;
      this.positions[i3] += (tx + entry.offsetX - this.positions[i3]) * alpha;
      this.positions[i3 + 1] += (ty + entry.offsetY - this.positions[i3 + 1]) * alpha;
      this.positions[i3 + 2] += (tz + entry.offsetZ - this.positions[i3 + 2]) * alpha;
    }
  }

  /**
   * Resolves cloth-on-cloth interpenetration using a zero-GC uniform-grid spatial hash.
   * Only vertices displaced beyond activeDispSq run 27-cell neighborhood queries (since two
   * nearly-resting non-adjacent vertices cannot collide by the triangle inequality), keeping
   * runtime overhead minimal even on high-resolution meshes.
   */
  private solveSelfCollisions(activeDispSq: number): void {
    const count = this.vertexCount;
    const pos = this.positions;
    const restPos = this.restPositions;
    const prevPos = this.prevPositions;
    const invM = this.invMass;
    const gridX = this.particleGridX;
    const gridY = this.particleGridY;

    const thickness = this.collisionThickness;
    const thicknessSq = thickness * thickness;
    const invCellSize = 1.0 / thickness;

    const cellStart = this.hashCellStart;
    const entries = this.hashEntries;
    const pHash = this.particleHash;
    const activeMask = this.activeCollisionMask;
    const activeIndices = this.activeCollisionIndices;
    const tableSize = this.hashTableSize;
    const tableMask = this.hashTableMask;

    // 1. Identify displaced (active) particles and count spatial hash bucket occupancy.
    cellStart.fill(0);
    let activeCount = 0;

    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      const px = pos[i3];
      const py = pos[i3 + 1];
      const pz = pos[i3 + 2];

      const rx = px - restPos[i3];
      const ry = py - restPos[i3 + 1];
      const rz = pz - restPos[i3 + 2];
      if (rx * rx + ry * ry + rz * rz > activeDispSq) {
        activeMask[i] = 1;
        activeIndices[activeCount++] = i;
      } else {
        activeMask[i] = 0;
      }

      const cx = Math.floor(px * invCellSize);
      const cy = Math.floor(py * invCellSize);
      const cz = Math.floor(pz * invCellSize);
      const h = (Math.imul(cx, 92837111) ^ Math.imul(cy, 689287499) ^ Math.imul(cz, 283923481)) & tableMask;
      pHash[i] = h;
      cellStart[h]++;
    }

    if (activeCount === 0) return;

    // 2. Prefix sum to compute bucket end offsets.
    let partialSum = 0;
    for (let h = 0; h < tableSize; h++) {
      partialSum += cellStart[h];
      cellStart[h] = partialSum;
    }
    cellStart[tableSize] = partialSum;

    // 3. Populate flat entry array using cached per-particle hashes.
    for (let i = 0; i < count; i++) {
      const h = pHash[i];
      cellStart[h]--;
      entries[cellStart[h]] = i;
    }

    // 4. Query 27 neighboring cells only for displaced particles.
    for (let a = 0; a < activeCount; a++) {
      const i = activeIndices[a];
      const w1 = invM[i];
      const i3 = i * 3;
      const px = pos[i3];
      const py = pos[i3 + 1];
      const pz = pos[i3 + 2];

      const cx = Math.floor(px * invCellSize);
      const cy = Math.floor(py * invCellSize);
      const cz = Math.floor(pz * invCellSize);
      const ix1 = gridX[i];
      const iy1 = gridY[i];

      for (let ox = -1; ox <= 1; ox++) {
        const hx = Math.imul(cx + ox, 92837111);
        for (let oy = -1; oy <= 1; oy++) {
          const hxy = hx ^ Math.imul(cy + oy, 689287499);
          for (let oz = -1; oz <= 1; oz++) {
            const h = (hxy ^ Math.imul(cz + oz, 283923481)) & tableMask;
            const start = cellStart[h];
            const end = cellStart[h + 1];

            for (let idx = start; idx < end; idx++) {
              const j = entries[idx];
              // Avoid duplicate checks: active-active pairs run once (j > i); active-resting always runs.
              if (j === i || (activeMask[j] === 1 && j < i)) continue;

              const w2 = invM[j];
              const wSum = w1 + w2;
              if (wSum === 0) continue;

              // Skip immediate structural/shear grid neighbors so self-collision never fights mesh edges.
              const gxDiff = ix1 - gridX[j];
              const gyDiff = iy1 - gridY[j];
              if (gxDiff >= -1 && gxDiff <= 1 && gyDiff >= -1 && gyDiff <= 1) continue;

              const j3 = j * 3;
              const dx = pos[i3] - pos[j3];
              const dy = pos[i3 + 1] - pos[j3 + 1];
              const dz = pos[i3 + 2] - pos[j3 + 2];
              const distSq = dx * dx + dy * dy + dz * dz;
              if (distSq >= thicknessSq || distSq < 1e-12) continue;

              const dist = Math.sqrt(distSq);
              const invDist = 1.0 / dist;
              const nx = dx * invDist;
              const ny = dy * invDist;
              const nz = dz * invDist;
              const push = (thickness - dist) / wSum;

              if (w1 > 0) {
                const s1 = push * w1;
                pos[i3] += nx * s1;
                pos[i3 + 1] += ny * s1;
                pos[i3 + 2] += nz * s1;
              }
              if (w2 > 0) {
                const s2 = push * w2;
                pos[j3] -= nx * s2;
                pos[j3 + 1] -= ny * s2;
                pos[j3 + 2] -= nz * s2;
              }

              // Subtle contact friction dampens relative sliding between stacked cloth layers.
              const relDx = (pos[i3] - prevPos[i3]) - (pos[j3] - prevPos[j3]);
              const relDy = (pos[i3 + 1] - prevPos[i3 + 1]) - (pos[j3 + 1] - prevPos[j3 + 1]);
              const relDz = (pos[i3 + 2] - prevPos[i3 + 2]) - (pos[j3 + 2] - prevPos[j3 + 2]);
              const relNormal = relDx * nx + relDy * ny + relDz * nz;
              const tanX = relDx - relNormal * nx;
              const tanY = relDy - relNormal * ny;
              const tanZ = relDz - relNormal * nz;
              const frictionScale = SELF_COLLISION_FRICTION / wSum;

              if (w1 > 0) {
                const f1 = frictionScale * w1;
                pos[i3] -= tanX * f1;
                pos[i3 + 1] -= tanY * f1;
                pos[i3 + 2] -= tanZ * f1;
              }
              if (w2 > 0) {
                const f2 = frictionScale * w2;
                pos[j3] += tanX * f2;
                pos[j3 + 1] += tanY * f2;
                pos[j3 + 2] += tanZ * f2;
              }
            }
          }
        }
      }
    }
  }
}
