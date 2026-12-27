import { describe, expect, it } from 'vitest';
import { createCameraRayFromNDC, raycastClothMesh } from '../interaction/MeshRaycaster';
import { ClothSolver } from '../physics/ClothSolver';
import {
  createLookAtMatrix,
  createPerspectiveMatrix,
  invertMat4,
  multiplyMat4,
} from '../render/math';

function buildCameraMatrices(width: number, height: number, fovDegrees = 40) {
  const fovRad = (fovDegrees * Math.PI) / 180;
  const aspect = width / height;
  const cameraZ = (height * 0.5) / Math.tan(fovRad * 0.5);
  const proj = createPerspectiveMatrix(fovRad, aspect, 0.1, 30.0);
  const view = createLookAtMatrix({ x: 0, y: 0, z: cameraZ }, { x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 });
  const viewProj = multiplyMat4(proj, view);
  const invViewProj = invertMat4(viewProj);
  if (!invViewProj) throw new Error('Failed to invert test view-projection matrix');
  return { viewProj, invViewProj, cameraZ };
}

describe('MeshRaycaster', () => {
  it('maps screen NDC rays to exact UV coordinates on a resting cloth', () => {
    const width = 3.2;
    const height = 2.0;
    const solver = new ClothSolver(width, height, { cols: 20, rows: 16 });
    const { invViewProj } = buildCameraMatrices(width, height);

    const samples = [
      { ndcX: 0, ndcY: 0, expectedU: 0.5, expectedV: 0.5 },
      { ndcX: -0.5, ndcY: 0.5, expectedU: 0.25, expectedV: 0.25 },
      { ndcX: 0.6, ndcY: -0.4, expectedU: 0.8, expectedV: 0.7 },
    ];

    for (const s of samples) {
      const ray = createCameraRayFromNDC(invViewProj, s.ndcX, s.ndcY);
      expect(ray).not.toBeNull();
      const hit = raycastClothMesh(solver.getMeshData(), ray!.origin, ray!.direction);
      expect(hit).not.toBeNull();
      expect(hit!.frontFacing).toBe(true);
      expect(hit!.u).toBeCloseTo(s.expectedU, 3);
      expect(hit!.v).toBeCloseTo(s.expectedV, 3);
    }
  });

  it('tracks shifted UV coordinates accurately after cloth deformation and window-width resize', () => {
    const solver = new ClothSolver(3.6, 2.0, {
      cols: 20,
      rows: 16,
      gravity: 0,
      windStrength: 0,
      dailyRestoreStiffness: 0,
    });

    // Resize width as if the browser window narrowed dynamically.
    solver.resize(2.4, 2.0);
    const meshAfterResize = solver.getMeshData();
    expect(meshAfterResize.width).toBeCloseTo(2.4, 4);

    // Pull the cloth center toward the right (+X) and slightly forward (+Z).
    solver.startGrab({ x: 0, y: 0, z: 0 }, 0.45);
    for (let i = 0; i < 30; i++) {
      solver.moveGrab({ x: 0.45, y: 0, z: 0.15 });
      solver.step(1 / 60);
    }

    // Raycast slightly right of screen center; because the center cloth (u=0.5) was pulled right,
    // the recovered UV at that screen position should now be smaller than the undeformed screen U!
    const { invViewProj } = buildCameraMatrices(2.4, 2.0);
    const ndcX = 0.35; // Undeformed screen U = 0.675
    const ray = createCameraRayFromNDC(invViewProj, ndcX, 0);
    expect(ray).not.toBeNull();

    const hit = raycastClothMesh(solver.getMeshData(), ray!.origin, ray!.direction);
    expect(hit).not.toBeNull();
    expect(hit!.u).toBeLessThan(0.6);
    expect(hit!.worldPos.z).toBeGreaterThan(0.02);
  });
});
