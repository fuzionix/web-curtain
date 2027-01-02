import { describe, expect, it } from 'vitest';
import { ClothSolver } from '../physics/ClothSolver';
import {
  createLookAtMatrix,
  createPerspectiveMatrix,
  invertMat4,
  multiplyMat4,
  projectPointToNDC,
  unprojectNDCToZPlane,
} from '../render/math';

describe('ClothSolver', () => {
  it('computes +Z front-facing normals on an undisturbed cloth mesh', () => {
    const solver = new ClothSolver(3.2, 2.0, { cols: 16, rows: 12 });
    const mesh = solver.getMeshData();

    for (let i = 0; i < mesh.vertexCount; i++) {
      const i3 = i * 3;
      expect(mesh.normals[i3]).toBeCloseTo(0, 5);
      expect(mesh.normals[i3 + 1]).toBeCloseTo(0, 5);
      expect(mesh.normals[i3 + 2]).toBeCloseTo(1, 5);
    }
  });

  it('alternates quad diagonals while keeping every triangle wound front-facing (+Z)', () => {
    const solver = new ClothSolver(2.0, 2.0, { cols: 4, rows: 4 });
    const mesh = solver.getMeshData();
    const { positions, indices } = mesh;

    // Verify every triangle's geometric normal points along +Z.
    for (let t = 0; t < indices.length; t += 3) {
      const a = indices[t] * 3;
      const b = indices[t + 1] * 3;
      const c = indices[t + 2] * 3;

      const e1x = positions[b] - positions[a];
      const e1y = positions[b + 1] - positions[a + 1];
      const e2x = positions[c] - positions[a];
      const e2y = positions[c + 1] - positions[a + 1];
      const nz = e1x * e2y - e1y * e2x;

      expect(nz).toBeGreaterThan(0);
    }

    // Adjacent quads (0,0) and (1,0) should split along opposite diagonals.
    const tl0 = 0;
    const tr0 = 1;
    const bl0 = 5;
    const br0 = 6;
    expect(Array.from(indices.slice(0, 6))).toEqual([tl0, bl0, br0, tl0, br0, tr0]);
    expect(Array.from(indices.slice(6, 12))).toEqual([1, 6, 2, 2, 6, 7]);
  });

  it('remains numerically stable and resists stretching over sustained simulation', () => {
    const solver = new ClothSolver(3.2, 2.0, {
      cols: 20,
      rows: 16,
      substeps: 4,
      iterations: 3,
      gravity: 9.8,
      windStrength: 1.5,
    });

    for (let frame = 0; frame < 120; frame++) {
      solver.step(1 / 60);
    }

    const mesh = solver.getMeshData();
    const restDy = 2.0 / 16;
    const vertsX = 21;

    for (let i = 0; i < mesh.positions.length; i++) {
      expect(Number.isFinite(mesh.positions[i])).toBe(true);
      expect(Number.isFinite(mesh.normals[i])).toBe(true);
    }

    // Verify vertical structural spacing remains tightly constrained against gravity stretch.
    const centerCol = 10;
    let maxStretchRatio = 0;
    for (let iy = 0; iy < 16; iy++) {
      const a = (iy * vertsX + centerCol) * 3;
      const b = ((iy + 1) * vertsX + centerCol) * 3;
      const dist = Math.hypot(
        mesh.positions[b] - mesh.positions[a],
        mesh.positions[b + 1] - mesh.positions[a + 1],
        mesh.positions[b + 2] - mesh.positions[a + 2],
      );
      maxStretchRatio = Math.max(maxStretchRatio, Math.abs(dist - restDy) / restDy);
    }

    expect(maxStretchRatio).toBeLessThan(0.08);
  });

  it('applies localized inward poke impulses with Gaussian falloff', () => {
    const solver = new ClothSolver(3.2, 2.0, {
      cols: 20,
      rows: 16,
      gravity: 0,
      windStrength: 0,
    });

    solver.applyImpulse({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -4.0 }, 0.35);
    solver.step(1 / 60);

    const mesh = solver.getMeshData();
    const centerIdx = 8 * 21 + 10;
    const cornerIdx = 16 * 21 + 20;

    expect(mesh.positions[centerIdx * 3 + 2]).toBeLessThan(-0.02);
    expect(Math.abs(mesh.positions[cornerIdx * 3 + 2])).toBeLessThan(0.001);
  });

  it('restores disturbed cloth back toward the flat rest plane in daily mode', () => {
    const solver = new ClothSolver(3.2, 2.0, {
      cols: 16,
      rows: 12,
      windStrength: 0,
      dailyRestoreStiffness: 20,
    });

    solver.applyImpulse({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -4.0 }, 0.45);
    solver.step(1 / 60);

    const mesh = solver.getMeshData();
    const centerIdx = 6 * 17 + 8;
    const peakDisplacement = Math.abs(mesh.positions[centerIdx * 3 + 2]);
    expect(peakDisplacement).toBeGreaterThan(0.01);

    for (let frame = 0; frame < 180; frame++) {
      solver.step(1 / 60);
    }

    expect(Math.abs(mesh.positions[centerIdx * 3 + 2])).toBeLessThan(peakDisplacement * 0.25);
  });

  it('prevents non-adjacent cloth layers from interpenetrating when peeled upward', () => {
    const cols = 16;
    const rows = 12;
    const width = 3.2;
    const height = 2.0;
    const solver = new ClothSolver(width, height, {
      cols,
      rows,
      gravity: 0,
      windStrength: 0,
      dailyRestoreStiffness: 16,
    });

    // Grab the bottom-center hem and peel it upward over the upper half of the curtain.
    expect(solver.startGrab({ x: 0, y: -0.95, z: 0 }, 0.3)).toBe(true);
    for (let frame = 1; frame <= 45; frame++) {
      const t = frame / 45;
      solver.moveGrab({ x: 0, y: -0.95 + t * 1.45, z: 0.04 });
      solver.step(1 / 60);
    }

    const mesh = solver.getMeshData();
    const vertsX = cols + 1;
    const minGridSpacing = Math.min(width / cols, height / rows);
    const expectedThickness = minGridSpacing * 0.65;

    let minNonAdjacentDist = Infinity;
    for (let i = 0; i < mesh.vertexCount; i++) {
      const ix1 = i % vertsX;
      const iy1 = Math.floor(i / vertsX);
      const i3 = i * 3;
      expect(Number.isFinite(mesh.positions[i3])).toBe(true);

      for (let j = i + 1; j < mesh.vertexCount; j++) {
        const ix2 = j % vertsX;
        const iy2 = Math.floor(j / vertsX);
        if (Math.abs(ix1 - ix2) <= 1 && Math.abs(iy1 - iy2) <= 1) continue;

        const j3 = j * 3;
        const d = Math.hypot(
          mesh.positions[i3] - mesh.positions[j3],
          mesh.positions[i3 + 1] - mesh.positions[j3 + 1],
          mesh.positions[i3 + 2] - mesh.positions[j3 + 2],
        );
        if (d < minNonAdjacentDist) {
          minNonAdjacentDist = d;
        }
      }
    }

    // Non-adjacent vertices should remain separated near collisionThickness instead of clipping through.
    expect(minNonAdjacentDist).toBeGreaterThan(expectedThickness * 0.85);
  });
});

describe('render math projection round-trip', () => {
  it('unprojects NDC coordinates back onto a target world Z plane accurately', () => {
    const proj = createPerspectiveMatrix((40 * Math.PI) / 180, 16 / 9, 0.1, 30);
    const view = createLookAtMatrix({ x: 0, y: 0, z: 2.75 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 });
    const viewProj = multiplyMat4(proj, view);
    const invViewProj = invertMat4(viewProj);

    expect(invViewProj).not.toBeNull();

    const sample = { x: 0.65, y: -0.42, z: 0.18 };
    const ndc = projectPointToNDC(viewProj, sample.x, sample.y, sample.z);
    expect(ndc).not.toBeNull();

    const recovered = unprojectNDCToZPlane(invViewProj!, ndc!.x, ndc!.y, sample.z);
    expect(recovered).not.toBeNull();
    expect(recovered!.x).toBeCloseTo(sample.x, 4);
    expect(recovered!.y).toBeCloseTo(sample.y, 4);
    expect(recovered!.z).toBeCloseTo(sample.z, 4);
  });
});
