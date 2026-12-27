export const BACKDROP_VERTEX_SHADER = `#version 300 es
precision highp float;

out vec2 vScreenUv;

// Full-screen triangle generated from gl_VertexID without any vertex buffer.
void main() {
  vec2 pos = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? 3.0 : -1.0
  );
  vScreenUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.9999, 1.0);
}
`;

export const BACKDROP_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 vScreenUv;

uniform vec3 uCenterColor;
uniform vec3 uEdgeColor;

out vec4 fragColor;

void main() {
  vec2 centered = (vScreenUv - 0.5) * vec2(1.15, 1.0);
  float dist = clamp(length(centered) * 1.45, 0.0, 1.0);
  float vignette = smoothstep(0.0, 1.0, dist);
  vec3 color = mix(uCenterColor, uEdgeColor, vignette);
  fragColor = vec4(color, 1.0);
}
`;

export const CLOTH_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec2 aUv;

uniform mat4 uViewProj;

out vec3 vWorldPos;
out vec3 vNormal;
out vec2 vUv;

void main() {
  vWorldPos = aPosition;
  vNormal = aNormal;
  vUv = aUv;
  gl_Position = uViewProj * vec4(aPosition, 1.0);
}
`;

export const CLOTH_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec3 vWorldPos;
in vec3 vNormal;
in vec2 vUv;

uniform sampler2D uTexture;
uniform int uHasTexture;
uniform vec3 uCameraPos;
uniform vec3 uLightDir;

uniform float uShadingStrength;
uniform float uFoldAoStrength;
uniform float uSheenStrength;
uniform float uSheenPower;
uniform vec3 uSheenColor;
uniform float uBackfaceBrightness;
uniform vec3 uBackfaceTint;
uniform float uOpacity;

out vec4 fragColor;

vec4 sampleFallbackFabric(vec2 uv) {
  vec2 grid = floor(uv * vec2(16.0, 12.0));
  float checker = mod(grid.x + grid.y, 2.0);
  vec3 base = mix(vec3(0.18, 0.21, 0.28), vec3(0.24, 0.28, 0.36), checker);
  return vec4(base, 1.0);
}

void main() {
  vec4 texColor = (uHasTexture == 1)
    ? texture(uTexture, vUv)
    : sampleFallbackFabric(vUv);

  vec3 N = normalize(vNormal);
  bool isBackface = !gl_FrontFacing;
  if (isBackface) {
    N = -N;
  }

  vec3 V = normalize(uCameraPos - vWorldPos);
  vec3 L = normalize(uLightDir);

  // Half-Lambert diffuse normalized against a flat +Z surface so an undisturbed
  // webpage retains true brightness while curved pleats show rich tonal roll-off.
  float nDotL = dot(N, L);
  float halfLambert = nDotL * 0.5 + 0.5;
  float restHalfLambert = max(dot(vec3(0.0, 0.0, 1.0), L) * 0.5 + 0.5, 0.25);
  float normalizedDiffuse = (halfLambert * halfLambert) / (restHalfLambert * restHalfLambert);
  float diffuseFactor = mix(1.0, clamp(normalizedDiffuse, 0.28, 1.18), uShadingStrength);

  // Fold Ambient Occlusion: deepens inward cavities (z < 0) and steeply angled creases
  // while leaving a flat resting surface completely unaffected.
  float inwardDepth = clamp(-vWorldPos.z * 2.2, 0.0, 1.0);
  float creaseTilt = 1.0 - clamp(abs(N.z), 0.0, 1.0);
  float foldOcclusion = clamp(inwardDepth * 0.6 + creaseTilt * 0.6, 0.0, 1.0);
  float aoFactor = 1.0 - foldOcclusion * uFoldAoStrength;

  // Fabric grazing sheen (Rim / Fresnel) emphasizes curved woven crests.
  float nDotV = clamp(dot(N, V), 0.0, 1.0);
  float rim = pow(1.0 - nDotV, uSheenPower);
  float sheenLightGate = 0.3 + 0.7 * halfLambert;
  vec3 sheen = uSheenColor * (rim * uSheenStrength * sheenLightGate);

  vec3 litColor;
  if (isBackface) {
    // Flipped curtain reverse side appears gently darkened and subtly backlit.
    litColor = texColor.rgb * diffuseFactor * aoFactor * uBackfaceBrightness * uBackfaceTint
      + sheen * 0.45;
  } else {
    litColor = texColor.rgb * diffuseFactor * aoFactor + sheen;
  }

  fragColor = vec4(litColor, texColor.a * uOpacity);
}
`;
