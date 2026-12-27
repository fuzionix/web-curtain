import type { ClothPhysicsConfig, Vec3 } from '../types';

/**
 * Fast deterministic 2D integer bit-mix hash returning a value in [-1, 1].
 * Avoids trig calls in hot physics loops while preserving smooth procedural wind turbulence.
 */
function hash2D(ix: number, iy: number): number {
  let h = (Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = (h ^ (h >>> 16)) >>> 0;
  return (h / 2147483647.5) - 1.0;
}

/**
 * Quintic smoothstep interpolation for C2-continuous Perlin-style value noise.
 */
function fade(t: number): number {
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

/**
 * Smooth 2D value noise in [-1, 1] used to modulate ambient wind gusts across the cloth.
 */
export function smoothNoise2D(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;

  const u = fade(fx);
  const v = fade(fy);

  const n00 = hash2D(ix, iy);
  const n10 = hash2D(ix + 1, iy);
  const n01 = hash2D(ix, iy + 1);
  const n11 = hash2D(ix + 1, iy + 1);

  const nx0 = n00 + (n10 - n00) * u;
  const nx1 = n01 + (n11 - n01) * u;
  return nx0 + (nx1 - nx0) * v;
}

/**
 * Evaluates a two-octave wind gust intensity in [0, 1.4] at a cloth world position and time.
 */
export function sampleWindField(
  x: number,
  y: number,
  time: number,
  frequency: number,
): number {
  const primary = smoothNoise2D(x * 0.75 * frequency + time * 0.65, y * 0.55 * frequency - time * 0.35);
  const detail = smoothNoise2D(x * 1.9 * frequency - time * 1.25, y * 1.5 * frequency + time * 0.8);
  // Shift toward positive gusts with gentle lulls so the curtain billows naturally rather than vibrating.
  return Math.max(0, 0.52 + primary * 0.45 + detail * 0.22);
}

/**
 * Precomputes per-vertex procedural wind gust intensities into a reusable buffer once per frame.
 */
export function fillVertexWindField(
  positions: Float32Array,
  vertexCount: number,
  time: number,
  frequency: number,
  outGusts: Float32Array,
): void {
  for (let i = 0; i < vertexCount; i++) {
    const i3 = i * 3;
    outGusts[i] = sampleWindField(positions[i3], positions[i3 + 1], time, frequency);
  }
}

/**
 * Applies aerodynamic normal drag to every cloth triangle:
 *   F_aero = -c * (v . n) * n
 * Motion perpendicular to the cloth surface experiences strong air resistance,
 * while tangential sliding along the surface is unimpeded.
 *
 * Also adds normal-aligned procedural wind acceleration so breeze billows curved folds realistically.
 */
export function applyAerodynamicAndWindForces(
  positions: Float32Array,
  velocities: Float32Array,
  invMass: Float32Array,
  indices: Uint32Array,
  referenceTriangleArea: number,
  config: ClothPhysicsConfig,
  vertexWindGusts: Float32Array,
  subDt: number,
): void {
  const triCount = indices.length / 3;
  const airDrag = config.airDrag;
  const windStrength = config.windStrength;

  const wd = config.windDirection;
  const wdLen = Math.sqrt(wd.x * wd.x + wd.y * wd.y + wd.z * wd.z) || 1.0;
  const windDirX = wd.x / wdLen;
  const windDirY = wd.y / wdLen;
  const windDirZ = wd.z / wdLen;

  const invRefArea = referenceTriangleArea > 1e-8 ? 1.0 / referenceTriangleArea : 1.0;

  for (let t = 0; t < triCount; t++) {
    const t3 = t * 3;
    const i0 = indices[t3];
    const i1 = indices[t3 + 1];
    const i2 = indices[t3 + 2];

    const w0 = invMass[i0];
    const w1 = invMass[i1];
    const w2 = invMass[i2];
    if (w0 === 0 && w1 === 0 && w2 === 0) continue;

    const p0 = i0 * 3;
    const p1 = i1 * 3;
    const p2 = i2 * 3;

    const e1x = positions[p1] - positions[p0];
    const e1y = positions[p1 + 1] - positions[p0 + 1];
    const e1z = positions[p1 + 2] - positions[p0 + 2];

    const e2x = positions[p2] - positions[p0];
    const e2y = positions[p2 + 1] - positions[p0 + 1];
    const e2z = positions[p2 + 2] - positions[p0 + 2];

    // Cross product magnitude equals twice the triangle area.
    const cx = e1y * e2z - e1z * e2y;
    const cy = e1z * e2x - e1x * e2z;
    const cz = e1x * e2y - e1y * e2x;
    const doubleArea = Math.sqrt(cx * cx + cy * cy + cz * cz);
    if (doubleArea < 1e-7) continue;

    const invDoubleArea = 1.0 / doubleArea;
    const nx = cx * invDoubleArea;
    const ny = cy * invDoubleArea;
    const nz = cz * invDoubleArea;
    const areaRatio = Math.min(2.5, (0.5 * doubleArea) * invRefArea);

    // Average triangle velocity for aerodynamic face drag.
    const avgVx = (velocities[p0] + velocities[p1] + velocities[p2]) * (1 / 3);
    const avgVy = (velocities[p0 + 1] + velocities[p1 + 1] + velocities[p2 + 1]) * (1 / 3);
    const avgVz = (velocities[p0 + 2] + velocities[p1 + 2] + velocities[p2 + 2]) * (1 / 3);

    let dvNormal = 0;

    if (airDrag > 0) {
      const vDotN = avgVx * nx + avgVy * ny + avgVz * nz;
      // Clamp per-substep drag fraction so fast pointer flings can never overshoot or reverse velocity.
      const dragFraction = Math.min(0.42, airDrag * areaRatio * subDt);
      dvNormal -= dragFraction * vDotN;
    }

    if (windStrength > 0) {
      const gust = (vertexWindGusts[i0] + vertexWindGusts[i1] + vertexWindGusts[i2]) * (1 / 3);
      const windDotN = windDirX * nx + windDirY * ny + windDirZ * nz;
      dvNormal += windStrength * gust * windDotN * areaRatio * subDt;
    }

    if (dvNormal === 0) continue;

    const dvx = nx * dvNormal;
    const dvy = ny * dvNormal;
    const dvz = nz * dvNormal;

    if (w0 > 0) {
      velocities[p0] += dvx;
      velocities[p0 + 1] += dvy;
      velocities[p0 + 2] += dvz;
    }
    if (w1 > 0) {
      velocities[p1] += dvx;
      velocities[p1 + 1] += dvy;
      velocities[p1 + 2] += dvz;
    }
    if (w2 > 0) {
      velocities[p2] += dvx;
      velocities[p2 + 1] += dvy;
      velocities[p2 + 2] += dvz;
    }
  }
}

/**
 * Applies a Gaussian-weighted velocity impulse centered at a 3D world point.
 * Used for click pokes, air-wake pointer ripples, and burst wind gusts.
 */
export function applyGaussianImpulse(
  positions: Float32Array,
  velocities: Float32Array,
  invMass: Float32Array,
  center: Vec3,
  impulse: Vec3,
  radius: number,
): void {
  if (radius <= 0) return;

  const particleCount = invMass.length;
  const radiusSq = radius * radius;
  // Standard deviation sigma = radius / 2 yields smooth falloff to ~13% at the boundary.
  const invTwoSigmaSq = 1.0 / (2.0 * (radius * 0.5) * (radius * 0.5));

  for (let i = 0; i < particleCount; i++) {
    if (invMass[i] === 0) continue;

    const i3 = i * 3;
    const dx = positions[i3] - center.x;
    const dy = positions[i3 + 1] - center.y;
    const dz = positions[i3 + 2] - center.z;
    const distSq = dx * dx + dy * dy + dz * dz;
    if (distSq > radiusSq) continue;

    const weight = Math.exp(-distSq * invTwoSigmaSq);
    velocities[i3] += impulse.x * weight;
    velocities[i3 + 1] += impulse.y * weight;
    velocities[i3 + 2] += impulse.z * weight;
  }
}
