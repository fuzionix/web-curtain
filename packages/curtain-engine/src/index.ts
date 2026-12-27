export { CurtainEngine } from './CurtainEngine';
export {
  createCameraRayFromNDC,
  interpolateHitUV,
  raycastClothMesh,
} from './interaction/MeshRaycaster';
export { ClothSolver } from './physics/ClothSolver';
export {
  applyAerodynamicAndWindForces,
  applyGaussianImpulse,
  fillVertexWindField,
  sampleWindField,
  smoothNoise2D,
} from './physics/Forces';
export { WebGL2Renderer } from './render/WebGL2Renderer';
export {
  createLookAtMatrix,
  createPerspectiveMatrix,
  invertMat4,
  multiplyMat4,
  projectPointToNDC,
  unprojectNDCToZPlane,
} from './render/math';
export {
  DEFAULT_BACKDROP_CONFIG,
  DEFAULT_MATERIAL_CONFIG,
  DEFAULT_PHYSICS_CONFIG,
  FABRIC_PRESETS,
} from './presets';
export type {
  ClothMeshData,
  ClothPhysicsConfig,
  ClothRaycastHit,
  CurtainBackdropConfig,
  CurtainEngineOptions,
  CurtainMaterialConfig,
  CurtainMediaSource,
  EngineTelemetry,
  FabricPreset,
  FabricPresetName,
  Ray3D,
  SourceOptions,
  Vec3,
} from './types';
