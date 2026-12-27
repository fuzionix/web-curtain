import type { ClothMeshData, ClothRaycastHit, Ray3D, Vec3 } from '../types';

const RAY_EPSILON = 1e-7;

/**
 * Unprojects a Normalized Device Coordinate (ndcX, ndcY) through the inverse
 * view-projection matrix to produce a normalized world-space camera ray.
 */
export function createCameraRayFromNDC(
  invViewProj: Float32Array,
  ndcX: number,
  ndcY: number,
): Ray3D | null {
  const near = transformPoint(invViewProj, ndcX, ndcY, -1.0);
  const far = transformPoint(invViewProj, ndcX, ndcY, 1.0);
  if (!near || !far) return null;

  const dx = far.x - near.x;
  const dy = far.y - near.y;
  const dz = far.z - near.z;
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (len < RAY_EPSILON) return null;

  const invLen = 1.0 / len;
  return {
    origin: near,
    direction: {
      x: dx * invLen,
      y: dy * invLen,
      z: dz * invLen,
    },
  };
}

/**
 * Reconstructs original surface texture coordinates (u, v) from triangle
 * barycentric coordinates (baryU, baryV) after a ray-triangle intersection.
 */
export function interpolateHitUV(
  uvs: Float32Array,
  i0: number,
  i1: number,
  i2: number,
  baryU: number,
  baryV: number,
): { u: number; v: number } {
  const baryW = 1.0 - baryU - baryV;
  const u = baryW * uvs[i0 * 2] + baryU * uvs[i1 * 2] + baryV * uvs[i2 * 2];
  const v = baryW * uvs[i0 * 2 + 1] + baryU * uvs[i1 * 2 + 1] + baryV * uvs[i2 * 2 + 1];
  return {
    u: Math.min(1.0, Math.max(0.0, u)),
    v: Math.min(1.0, Math.max(0.0, v)),
  };
}

/**
 * Performs double-sided Möller–Trumbore ray-triangle intersection across the
 * deformed cloth mesh and returns the closest hit with reverse-mapped UVs.
 */
export function raycastClothMesh(
  mesh: ClothMeshData,
  rayOrigin: Vec3,
  rayDir: Vec3,
): ClothRaycastHit | null {
  const pos = mesh.positions;
  const uvs = mesh.uvs;
  const indices = mesh.indices;
  const triCount = mesh.triangleCount;

  const ox = rayOrigin.x;
  const oy = rayOrigin.y;
  const oz = rayOrigin.z;
  const dx = rayDir.x;
  const dy = rayDir.y;
  const dz = rayDir.z;

  let bestT = Infinity;
  let bestTri = -1;
  let bestBaryU = 0;
  let bestBaryV = 0;
  let bestDet = 0;

  for (let t = 0; t < triCount; t++) {
    const t3 = t * 3;
    const i0 = indices[t3];
    const i1 = indices[t3 + 1];
    const i2 = indices[t3 + 2];

    const p0 = i0 * 3;
    const p1 = i1 * 3;
    const p2 = i2 * 3;

    const v0x = pos[p0];
    const v0y = pos[p0 + 1];
    const v0z = pos[p0 + 2];

    const e1x = pos[p1] - v0x;
    const e1y = pos[p1 + 1] - v0y;
    const e1z = pos[p1 + 2] - v0z;

    const e2x = pos[p2] - v0x;
    const e2y = pos[p2 + 1] - v0y;
    const e2z = pos[p2 + 2] - v0z;

    // pVec = rayDir x edge2
    const px = dy * e2z - dz * e2y;
    const py = dz * e2x - dx * e2z;
    const pz = dx * e2y - dy * e2x;

    const det = e1x * px + e1y * py + e1z * pz;
    // Double-sided check: only reject rays nearly parallel to the triangle plane.
    if (Math.abs(det) < RAY_EPSILON) continue;

    const invDet = 1.0 / det;

    // tVec = rayOrigin - v0
    const tx = ox - v0x;
    const ty = oy - v0y;
    const tz = oz - v0z;

    const baryU = (tx * px + ty * py + tz * pz) * invDet;
    if (baryU < 0.0 || baryU > 1.0) continue;

    // qVec = tVec x edge1
    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;

    const baryV = (dx * qx + dy * qy + dz * qz) * invDet;
    if (baryV < 0.0 || baryU + baryV > 1.0) continue;

    const hitT = (e2x * qx + e2y * qy + e2z * qz) * invDet;
    if (hitT > RAY_EPSILON && hitT < bestT) {
      bestT = hitT;
      bestTri = t;
      bestBaryU = baryU;
      bestBaryV = baryV;
      bestDet = det;
    }
  }

  if (bestTri === -1) return null;

  const t3 = bestTri * 3;
  const { u, v } = interpolateHitUV(
    uvs,
    indices[t3],
    indices[t3 + 1],
    indices[t3 + 2],
    bestBaryU,
    bestBaryV,
  );

  return {
    worldPos: {
      x: ox + dx * bestT,
      y: oy + dy * bestT,
      z: oz + dz * bestT,
    },
    u,
    v,
    distance: bestT,
    triangleIndex: bestTri,
    // With CCW front-face winding viewed from +Z, positive det corresponds to front-facing hits.
    frontFacing: bestDet > 0,
  };
}

function transformPoint(invViewProj: Float32Array, x: number, y: number, z: number): Vec3 | null {
  const wx = invViewProj[0] * x + invViewProj[4] * y + invViewProj[8] * z + invViewProj[12];
  const wy = invViewProj[1] * x + invViewProj[5] * y + invViewProj[9] * z + invViewProj[13];
  const wz = invViewProj[2] * x + invViewProj[6] * y + invViewProj[10] * z + invViewProj[14];
  const ww = invViewProj[3] * x + invViewProj[7] * y + invViewProj[11] * z + invViewProj[15];
  if (Math.abs(ww) < RAY_EPSILON) return null;
  const invW = 1.0 / ww;
  return { x: wx * invW, y: wy * invW, z: wz * invW };
}
