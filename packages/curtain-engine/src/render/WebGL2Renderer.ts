import { DEFAULT_BACKDROP_CONFIG, DEFAULT_MATERIAL_CONFIG } from '../presets';
import type {
  ClothMeshData,
  CurtainBackdropConfig,
  CurtainMaterialConfig,
  CurtainMediaSource,
  SourceOptions,
  Vec3,
} from '../types';
import {
  createLookAtMatrix,
  createPerspectiveMatrix,
  invertMat4,
  multiplyMat4,
} from './math';
import {
  BACKDROP_FRAGMENT_SHADER,
  BACKDROP_VERTEX_SHADER,
  CLOTH_FRAGMENT_SHADER,
  CLOTH_VERTEX_SHADER,
} from './shaders/cloth.glsl';

interface ClothUniformLocations {
  uViewProj: WebGLUniformLocation | null;
  uTexture: WebGLUniformLocation | null;
  uHasTexture: WebGLUniformLocation | null;
  uCameraPos: WebGLUniformLocation | null;
  uLightDir: WebGLUniformLocation | null;
  uShadingStrength: WebGLUniformLocation | null;
  uFoldAoStrength: WebGLUniformLocation | null;
  uSheenStrength: WebGLUniformLocation | null;
  uSheenPower: WebGLUniformLocation | null;
  uSheenColor: WebGLUniformLocation | null;
  uBackfaceBrightness: WebGLUniformLocation | null;
  uBackfaceTint: WebGLUniformLocation | null;
  uOpacity: WebGLUniformLocation | null;
}

interface BackdropUniformLocations {
  uCenterColor: WebGLUniformLocation | null;
  uEdgeColor: WebGLUniformLocation | null;
}

/**
 * WebGL2 renderer responsible for DPR-scaled viewport management, anisotropic
 * texture sampling, demand-driven video frame uploads, and double-sided fabric shading.
 */
export class WebGL2Renderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;

  private readonly backdropProgram: WebGLProgram;
  private readonly backdropVao: WebGLVertexArrayObject;
  private readonly backdropUniforms: BackdropUniformLocations;

  private readonly clothProgram: WebGLProgram;
  private readonly clothVao: WebGLVertexArrayObject;
  private readonly clothUniforms: ClothUniformLocations;

  private readonly positionBuffer: WebGLBuffer;
  private readonly normalBuffer: WebGLBuffer;
  private readonly uvBuffer: WebGLBuffer;
  private readonly indexBuffer: WebGLBuffer;
  private readonly texture: WebGLTexture;

  private readonly anisotropicExt: EXT_texture_filter_anisotropic | null;
  private readonly maxAnisotropy: number;

  private material: CurtainMaterialConfig;
  private backdrop: CurtainBackdropConfig;
  private fovRadians: number;
  private fitScale: number;

  private aspect = 16 / 9;
  private clothHeight = 2.0;
  private cameraPos: Vec3 = { x: 0, y: 0, z: 2.75 };
  private viewProjMatrix: Float32Array = new Float32Array(16);
  private invViewProjMatrix: Float32Array = new Float32Array(16);

  private indexCount = 0;
  private allocatedVertexCount = 0;

  private source: CurtainMediaSource | null = null;
  private sourceIsDynamic = false;
  private textureDirty = false;
  private hasUploadedTexture = false;
  private videoFrameHandle: number | null = null;
  private videoResizeHandler: (() => void) | null = null;
  private lastVideoTime = -1;
  private imageLoadHandler: (() => void) | null = null;

  constructor(
    canvas: HTMLCanvasElement,
    options: {
      material?: Partial<CurtainMaterialConfig>;
      backdrop?: Partial<CurtainBackdropConfig>;
      fovDegrees?: number;
      fitScale?: number;
    } = {},
  ) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: true,
      depth: true,
      powerPreference: 'high-performance',
    });
    if (!gl) {
      throw new Error('WebGL2 context could not be initialized on the provided canvas.');
    }
    this.gl = gl;

    this.material = { ...DEFAULT_MATERIAL_CONFIG, ...(options.material ?? {}) };
    this.backdrop = { ...DEFAULT_BACKDROP_CONFIG, ...(options.backdrop ?? {}) };
    this.fovRadians = ((options.fovDegrees ?? 40) * Math.PI) / 180;
    this.fitScale = Math.min(1.0, Math.max(0.5, options.fitScale ?? 1.0));

    this.anisotropicExt =
      gl.getExtension('EXT_texture_filter_anisotropic') ??
      gl.getExtension('MOZ_EXT_texture_filter_anisotropic') ??
      gl.getExtension('WEBKIT_EXT_texture_filter_anisotropic');
    this.maxAnisotropy = this.anisotropicExt
      ? Math.min(8, gl.getParameter(this.anisotropicExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT) as number)
      : 1;

    this.backdropProgram = this.createProgram(BACKDROP_VERTEX_SHADER, BACKDROP_FRAGMENT_SHADER);
    this.clothProgram = this.createProgram(CLOTH_VERTEX_SHADER, CLOTH_FRAGMENT_SHADER);

    this.backdropVao = this.mustCreate(gl.createVertexArray(), 'backdrop VAO');
    this.clothVao = this.mustCreate(gl.createVertexArray(), 'cloth VAO');

    this.positionBuffer = this.mustCreate(gl.createBuffer(), 'position buffer');
    this.normalBuffer = this.mustCreate(gl.createBuffer(), 'normal buffer');
    this.uvBuffer = this.mustCreate(gl.createBuffer(), 'UV buffer');
    this.indexBuffer = this.mustCreate(gl.createBuffer(), 'index buffer');
    this.texture = this.mustCreate(gl.createTexture(), 'media texture');

    this.backdropUniforms = {
      uCenterColor: gl.getUniformLocation(this.backdropProgram, 'uCenterColor'),
      uEdgeColor: gl.getUniformLocation(this.backdropProgram, 'uEdgeColor'),
    };

    this.clothUniforms = {
      uViewProj: gl.getUniformLocation(this.clothProgram, 'uViewProj'),
      uTexture: gl.getUniformLocation(this.clothProgram, 'uTexture'),
      uHasTexture: gl.getUniformLocation(this.clothProgram, 'uHasTexture'),
      uCameraPos: gl.getUniformLocation(this.clothProgram, 'uCameraPos'),
      uLightDir: gl.getUniformLocation(this.clothProgram, 'uLightDir'),
      uShadingStrength: gl.getUniformLocation(this.clothProgram, 'uShadingStrength'),
      uFoldAoStrength: gl.getUniformLocation(this.clothProgram, 'uFoldAoStrength'),
      uSheenStrength: gl.getUniformLocation(this.clothProgram, 'uSheenStrength'),
      uSheenPower: gl.getUniformLocation(this.clothProgram, 'uSheenPower'),
      uSheenColor: gl.getUniformLocation(this.clothProgram, 'uSheenColor'),
      uBackfaceBrightness: gl.getUniformLocation(this.clothProgram, 'uBackfaceBrightness'),
      uBackfaceTint: gl.getUniformLocation(this.clothProgram, 'uBackfaceTint'),
      uOpacity: gl.getUniformLocation(this.clothProgram, 'uOpacity'),
    };

    this.initTextureParameters();
    this.configureClothVao();

    // Double-sided cloth rendering requires back-face culling disabled.
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    this.updateCameraMatrices();
  }

  public updateMaterial(partial: Partial<CurtainMaterialConfig>): void {
    this.material = { ...this.material, ...partial };
  }

  public getMaterial(): Readonly<CurtainMaterialConfig> {
    return this.material;
  }

  public updateBackdrop(partial: Partial<CurtainBackdropConfig>): void {
    this.backdrop = { ...this.backdrop, ...partial };
  }

  /**
   * Resizes the WebGL drawing buffer using devicePixelRatio to keep webpage text razor sharp.
   */
  public resize(cssWidth: number, cssHeight: number, clothHeight = 2.0): { width: number; height: number } {
    const safeCssW = Math.max(1, cssWidth);
    const safeCssH = Math.max(1, cssHeight);
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;

    const pixelW = Math.max(1, Math.round(safeCssW * dpr));
    const pixelH = Math.max(1, Math.round(safeCssH * dpr));

    if (this.canvas.width !== pixelW || this.canvas.height !== pixelH) {
      this.canvas.width = pixelW;
      this.canvas.height = pixelH;
    }

    this.gl.viewport(0, 0, pixelW, pixelH);
    this.aspect = safeCssW / safeCssH;
    this.clothHeight = clothHeight;
    this.updateCameraMatrices();

    return { width: clothHeight * this.aspect, height: clothHeight };
  }

  /**
   * Uploads static cloth topology (UVs, triangle indices) and pre-allocates dynamic VBOs.
   */
  public bindMeshTopology(mesh: ClothMeshData): void {
    const gl = this.gl;
    this.allocatedVertexCount = mesh.vertexCount;
    this.indexCount = mesh.indices.length;

    gl.bindVertexArray(this.clothVao);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.DYNAMIC_DRAW);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.normalBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.normals, gl.DYNAMIC_DRAW);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.uvs, gl.STATIC_DRAW);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);

    gl.bindVertexArray(null);
  }

  /**
   * Binds an image, video, canvas, or ImageBitmap as the curtain's surface texture.
   * For HTMLVideoElement, uses requestVideoFrameCallback so GPU uploads occur only on new frames.
   */
  public setSource(source: CurtainMediaSource | null, options: SourceOptions = {}): void {
    this.detachSourceListeners();

    this.source = source;
    this.sourceIsDynamic = options.dynamic ?? false;
    this.textureDirty = false;
    this.lastVideoTime = -1;

    if (!source) {
      this.hasUploadedTexture = false;
      return;
    }

    if (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) {
      if (source.complete && source.naturalWidth > 0) {
        this.textureDirty = true;
      } else {
        this.imageLoadHandler = () => {
          this.textureDirty = true;
        };
        source.addEventListener('load', this.imageLoadHandler, { once: true });
      }
      return;
    }

    if (typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement) {
      const video = source;
      if (video.readyState >= 2) {
        this.textureDirty = true;
      }
      // Immediately flag re-upload when the MediaStream resolution adapts to window resizes.
      this.videoResizeHandler = () => {
        if (this.source === video) {
          this.textureDirty = true;
        }
      };
      video.addEventListener('resize', this.videoResizeHandler);

      if (typeof video.requestVideoFrameCallback === 'function') {
        const scheduleNext = () => {
          if (this.source !== video) return;
          this.textureDirty = true;
          this.videoFrameHandle = video.requestVideoFrameCallback(scheduleNext);
        };
        this.videoFrameHandle = video.requestVideoFrameCallback(scheduleNext);
      }
      return;
    }

    // HTMLCanvasElement or ImageBitmap are ready immediately.
    this.textureDirty = true;
  }

  /**
   * Explicitly marks a canvas source for texture re-upload on the next rendered frame.
   */
  public markSourceDirty(): void {
    if (this.source) {
      this.textureDirty = true;
    }
  }

  public getViewProjMatrix(): Float32Array {
    return this.viewProjMatrix;
  }

  public getInverseViewProjMatrix(): Float32Array {
    return this.invViewProjMatrix;
  }

  public getCameraPosition(): Readonly<Vec3> {
    return this.cameraPos;
  }

  /**
   * Renders the opaque stage backdrop followed by the lit double-sided cloth mesh.
   */
  public render(mesh: ClothMeshData): void {
    const gl = this.gl;

    if (mesh.vertexCount !== this.allocatedVertexCount || mesh.indices.length !== this.indexCount) {
      this.bindMeshTopology(mesh);
    }

    this.uploadSourceTextureIfNeeded();

    gl.clear(gl.DEPTH_BUFFER_BIT);

    // 1. Opaque stage backdrop (hides any underlying DOM and provides theatrical depth).
    gl.depthMask(false);
    gl.disable(gl.BLEND);
    gl.useProgram(this.backdropProgram);
    gl.uniform3fv(this.backdropUniforms.uCenterColor, this.backdrop.centerColor);
    gl.uniform3fv(this.backdropUniforms.uEdgeColor, this.backdrop.edgeColor);
    gl.bindVertexArray(this.backdropVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 2. Dynamic cloth mesh pass with alpha blending for sheer presets.
    gl.depthMask(true);
    gl.enable(gl.BLEND);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, mesh.positions);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.normalBuffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, mesh.normals);

    gl.useProgram(this.clothProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);

    gl.uniformMatrix4fv(this.clothUniforms.uViewProj, false, this.viewProjMatrix);
    gl.uniform1i(this.clothUniforms.uTexture, 0);
    gl.uniform1i(this.clothUniforms.uHasTexture, this.hasUploadedTexture ? 1 : 0);
    gl.uniform3f(
      this.clothUniforms.uCameraPos,
      this.cameraPos.x,
      this.cameraPos.y,
      this.cameraPos.z,
    );
    gl.uniform3fv(this.clothUniforms.uLightDir, this.material.lightDirection);
    gl.uniform1f(this.clothUniforms.uShadingStrength, this.material.shadingStrength);
    gl.uniform1f(this.clothUniforms.uFoldAoStrength, this.material.foldAoStrength);
    gl.uniform1f(this.clothUniforms.uSheenStrength, this.material.sheenStrength);
    gl.uniform1f(this.clothUniforms.uSheenPower, this.material.sheenPower);
    gl.uniform3fv(this.clothUniforms.uSheenColor, this.material.sheenColor);
    gl.uniform1f(this.clothUniforms.uBackfaceBrightness, this.material.backfaceBrightness);
    gl.uniform3fv(this.clothUniforms.uBackfaceTint, this.material.backfaceTint);
    gl.uniform1f(this.clothUniforms.uOpacity, this.material.opacity);

    gl.bindVertexArray(this.clothVao);
    gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_INT, 0);
    gl.bindVertexArray(null);
  }

  public dispose(): void {
    this.detachSourceListeners();
    const gl = this.gl;
    gl.deleteBuffer(this.positionBuffer);
    gl.deleteBuffer(this.normalBuffer);
    gl.deleteBuffer(this.uvBuffer);
    gl.deleteBuffer(this.indexBuffer);
    gl.deleteTexture(this.texture);
    gl.deleteVertexArray(this.clothVao);
    gl.deleteVertexArray(this.backdropVao);
    gl.deleteProgram(this.clothProgram);
    gl.deleteProgram(this.backdropProgram);
  }

  private updateCameraMatrices(): void {
    // Position the perspective camera so the resting cloth at z = 0 fills `fitScale` of viewport height.
    const halfVisibleHeight = (this.clothHeight * 0.5) / this.fitScale;
    const cameraZ = halfVisibleHeight / Math.tan(this.fovRadians * 0.5);
    this.cameraPos = { x: 0, y: 0, z: cameraZ };

    const proj = createPerspectiveMatrix(this.fovRadians, this.aspect, 0.1, 30.0);
    const view = createLookAtMatrix(
      this.cameraPos,
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 1, z: 0 },
    );

    this.viewProjMatrix = multiplyMat4(proj, view);
    const inverted = invertMat4(this.viewProjMatrix);
    if (inverted) {
      this.invViewProjMatrix = inverted;
    }
  }

  private initTextureParameters(): void {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    // Keep UNPACK_FLIP_Y_WEBGL = false so UV v=0 aligns with the top edge of DOM/media sources.
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // Use LINEAR instead of LINEAR_MIPMAP_LINEAR so minor perspective shifts or subtle folds
    // do not blend in half-resolution mip levels and soften webpage text.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    if (this.anisotropicExt && this.maxAnisotropy > 1) {
      gl.texParameterf(
        gl.TEXTURE_2D,
        this.anisotropicExt.TEXTURE_MAX_ANISOTROPY_EXT,
        this.maxAnisotropy,
      );
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  private configureClothVao(): void {
    const gl = this.gl;
    gl.bindVertexArray(this.clothVao);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.normalBuffer);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuffer);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
    gl.bindVertexArray(null);
  }

  private uploadSourceTextureIfNeeded(): void {
    if (!this.source) return;

    const isVideo =
      typeof HTMLVideoElement !== 'undefined' && this.source instanceof HTMLVideoElement;

    if (isVideo) {
      const video = this.source as HTMLVideoElement;
      if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
        return;
      }
      // Fallback change detection for browsers without requestVideoFrameCallback.
      if (typeof video.requestVideoFrameCallback !== 'function') {
        if (video.currentTime !== this.lastVideoTime) {
          this.lastVideoTime = video.currentTime;
          this.textureDirty = true;
        }
      }
    } else if (this.sourceIsDynamic) {
      this.textureDirty = true;
    }

    if (!this.textureDirty) return;

    if (
      typeof HTMLImageElement !== 'undefined' &&
      this.source instanceof HTMLImageElement &&
      (!this.source.complete || this.source.naturalWidth === 0)
    ) {
      return;
    }

    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.source);
    gl.bindTexture(gl.TEXTURE_2D, null);

    this.textureDirty = false;
    this.hasUploadedTexture = true;
  }

  private detachSourceListeners(): void {
    if (!this.source) return;

    if (typeof HTMLVideoElement !== 'undefined' && this.source instanceof HTMLVideoElement) {
      const video = this.source;
      if (this.videoFrameHandle !== null && typeof video.cancelVideoFrameCallback === 'function') {
        video.cancelVideoFrameCallback(this.videoFrameHandle);
      }
      this.videoFrameHandle = null;
      if (this.videoResizeHandler) {
        video.removeEventListener('resize', this.videoResizeHandler);
        this.videoResizeHandler = null;
      }
    }

    if (
      typeof HTMLImageElement !== 'undefined' &&
      this.source instanceof HTMLImageElement &&
      this.imageLoadHandler
    ) {
      this.source.removeEventListener('load', this.imageLoadHandler);
      this.imageLoadHandler = null;
    }
  }

  private createProgram(vertexSource: string, fragmentSource: string): WebGLProgram {
    const gl = this.gl;
    const vs = this.compileShader(gl.VERTEX_SHADER, vertexSource);
    const fs = this.compileShader(gl.FRAGMENT_SHADER, fragmentSource);

    const program = this.mustCreate(gl.createProgram(), 'WebGLProgram');
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);

    const linked = gl.getProgramParameter(program, gl.LINK_STATUS);
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    if (!linked) {
      const log = gl.getProgramInfoLog(program) ?? 'Unknown shader link error';
      gl.deleteProgram(program);
      throw new Error(`WebGL2 program link failed: ${log}`);
    }
    return program;
  }

  private compileShader(type: number, source: string): WebGLShader {
    const gl = this.gl;
    const shader = this.mustCreate(gl.createShader(type), 'WebGLShader');
    gl.shaderSource(shader, source);
    gl.compileShader(shader);

    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) ?? 'Unknown shader compile error';
      gl.deleteShader(shader);
      throw new Error(`WebGL2 shader compile failed: ${log}`);
    }
    return shader;
  }

  private mustCreate<T>(resource: T | null, label: string): T {
    if (!resource) {
      throw new Error(`Failed to allocate WebGL2 ${label}.`);
    }
    return resource;
  }
}
