import type { Vec3 } from '../types';

/**
 * Creates a column-major right-handed OpenGL/WebGL perspective projection matrix.
 */
export function createPerspectiveMatrix(
  fovYRadians: number,
  aspect: number,
  near: number,
  far: number,
): Float32Array {
  const f = 1.0 / Math.tan(fovYRadians * 0.5);
  const nf = 1.0 / (near - far);
  const out = new Float32Array(16);

  out[0] = f / Math.max(aspect, 1e-5);
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1.0;
  out[14] = 2.0 * far * near * nf;

  return out;
}

/**
 * Creates a column-major right-handed lookAt view matrix.
 */
export function createLookAtMatrix(eye: Vec3, target: Vec3, up: Vec3): Float32Array {
  let zx = eye.x - target.x;
  let zy = eye.y - target.y;
  let zz = eye.z - target.z;
  const zLen = Math.hypot(zx, zy, zz) || 1.0;
  zx /= zLen;
  zy /= zLen;
  zz /= zLen;

  let xx = up.y * zz - up.z * zy;
  let xy = up.z * zx - up.x * zz;
  let xz = up.x * zy - up.y * zx;
  const xLen = Math.hypot(xx, xy, xz) || 1.0;
  xx /= xLen;
  xy /= xLen;
  xz /= xLen;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  const out = new Float32Array(16);
  out[0] = xx;
  out[1] = yx;
  out[2] = zx;
  out[3] = 0;

  out[4] = xy;
  out[5] = yy;
  out[6] = zy;
  out[7] = 0;

  out[8] = xz;
  out[9] = yz;
  out[10] = zz;
  out[11] = 0;

  out[12] = -(xx * eye.x + xy * eye.y + xz * eye.z);
  out[13] = -(yx * eye.x + yy * eye.y + yz * eye.z);
  out[14] = -(zx * eye.x + zy * eye.y + zz * eye.z);
  out[15] = 1;

  return out;
}

/**
 * Multiplies two column-major 4x4 matrices (out = a * b).
 */
export function multiplyMat4(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    const c4 = col * 4;
    const b0 = b[c4];
    const b1 = b[c4 + 1];
    const b2 = b[c4 + 2];
    const b3 = b[c4 + 3];

    out[c4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[c4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[c4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[c4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

/**
 * Computes the inverse of a column-major 4x4 matrix, or null if singular.
 */
export function invertMat4(m: Float32Array): Float32Array | null {
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];

  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;

  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (Math.abs(det) < 1e-10) return null;
  const invDet = 1.0 / det;

  const out = new Float32Array(16);
  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * invDet;
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * invDet;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * invDet;
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * invDet;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * invDet;
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * invDet;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * invDet;
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * invDet;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * invDet;
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * invDet;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * invDet;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * invDet;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * invDet;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * invDet;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * invDet;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * invDet;
  return out;
}

/**
 * Projects a world-space point into Normalized Device Coordinates [-1, 1]^3.
 */
export function projectPointToNDC(
  viewProj: Float32Array,
  x: number,
  y: number,
  z: number,
): Vec3 | null {
  const cx = viewProj[0] * x + viewProj[4] * y + viewProj[8] * z + viewProj[12];
  const cy = viewProj[1] * x + viewProj[5] * y + viewProj[9] * z + viewProj[13];
  const cz = viewProj[2] * x + viewProj[6] * y + viewProj[10] * z + viewProj[14];
  const cw = viewProj[3] * x + viewProj[7] * y + viewProj[11] * z + viewProj[15];
  if (Math.abs(cw) < 1e-6) return null;
  const invW = 1.0 / cw;
  return { x: cx * invW, y: cy * invW, z: cz * invW };
}

/**
 * Intersects the camera ray passing through (ndcX, ndcY) with the plane z = planeZ.
 */
export function unprojectNDCToZPlane(
  invViewProj: Float32Array,
  ndcX: number,
  ndcY: number,
  planeZ: number,
): Vec3 | null {
  const near = transformNDC(invViewProj, ndcX, ndcY, -1.0);
  const far = transformNDC(invViewProj, ndcX, ndcY, 1.0);
  if (!near || !far) return null;

  const dz = far.z - near.z;
  if (Math.abs(dz) < 1e-6) return null;

  const t = (planeZ - near.z) / dz;
  return {
    x: near.x + (far.x - near.x) * t,
    y: near.y + (far.y - near.y) * t,
    z: planeZ,
  };
}

function transformNDC(invViewProj: Float32Array, x: number, y: number, z: number): Vec3 | null {
  const wx = invViewProj[0] * x + invViewProj[4] * y + invViewProj[8] * z + invViewProj[12];
  const wy = invViewProj[1] * x + invViewProj[5] * y + invViewProj[9] * z + invViewProj[13];
  const wz = invViewProj[2] * x + invViewProj[6] * y + invViewProj[10] * z + invViewProj[14];
  const ww = invViewProj[3] * x + invViewProj[7] * y + invViewProj[11] * z + invViewProj[15];
  if (Math.abs(ww) < 1e-6) return null;
  const invW = 1.0 / ww;
  return { x: wx * invW, y: wy * invW, z: wz * invW };
}
