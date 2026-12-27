interface RestrictionTargetConstructor {
  fromElement(element: Element): Promise<unknown>;
}

interface RestrictableVideoTrack extends MediaStreamTrack {
  restrictTo?: (target: unknown) => Promise<void>;
}

interface WindowWithElementCapture extends Window {
  RestrictionTarget?: RestrictionTargetConstructor;
}

interface SavedBodyStyles {
  isolation: string;
  backgroundColor: string;
  position: string;
  height: string;
  boxSizing: string;
  overflowX: string;
  overflowY: string;
  rootBackgroundColor: string;
  rootOverflow: string;
  rootHeight: string;
}

export interface PhysicalResolution {
  width: number;
  height: number;
}

export interface BodyOverflowInput {
  rootOverflowX: string;
  rootOverflowY: string;
  bodyOverflowX: string;
  bodyOverflowY: string;
}

export interface ResolvedBodyOverflow {
  overflowX: 'hidden' | 'auto' | 'scroll';
  overflowY: 'hidden' | 'auto' | 'scroll';
}

const DEFAULT_FRAME_RATE = 60;
const RESIZE_CONSTRAINT_THROTTLE_MS = 120;

export function computePhysicalResolution(
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio: number,
): PhysicalResolution {
  const safeDpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  return {
    width: Math.max(1, Math.round(cssWidth * safeDpr)),
    height: Math.max(1, Math.round(cssHeight * safeDpr)),
  };
}

/**
 * Resolves the overflow-x / overflow-y values to apply when turning document.body
 * into a viewport-sized scroll container during Element Capture. Preserves explicit
 * hidden axes (so non-scrolling apps never gain scrollbars) and explicit scroll
 * axes (so sites like YouTube keep their existing scrollbar gutter).
 */
export function resolveBodyCaptureOverflow(input: BodyOverflowInput): ResolvedBodyOverflow {
  const resolveAxis = (rootVal: string, bodyVal: string): 'hidden' | 'auto' | 'scroll' => {
    if (rootVal === 'hidden' || rootVal === 'clip' || bodyVal === 'hidden' || bodyVal === 'clip') {
      return 'hidden';
    }
    if (rootVal === 'scroll' || bodyVal === 'scroll') {
      return 'scroll';
    }
    return 'auto';
  };

  return {
    overflowX: resolveAxis(input.rootOverflowX, input.bodyOverflowX),
    overflowY: resolveAxis(input.rootOverflowY, input.bodyOverflowY),
  };
}

export function buildVideoTrackConstraints(resolution: PhysicalResolution): MediaTrackConstraints {
  return {
    width: { ideal: resolution.width },
    height: { ideal: resolution.height },
    frameRate: { ideal: DEFAULT_FRAME_RATE, max: DEFAULT_FRAME_RATE },
  };
}

export class CaptureUserGestureRequiredError extends Error {
  constructor(message = 'Tab capture requires a direct click on the page.') {
    super(message);
    this.name = 'CaptureUserGestureRequiredError';
  }
}

export class CaptureUnsupportedError extends Error {
  constructor(
    message = 'Element Capture API (RestrictionTarget) requires Chrome 132+ or Edge 132+.',
  ) {
    super(message);
    this.name = 'CaptureUnsupportedError';
  }
}

export class CaptureCancelledError extends Error {
  constructor(message = 'Screen capture permission was cancelled.') {
    super(message);
    this.name = 'CaptureCancelledError';
  }
}

/**
 * Manages Element Capture API (RestrictionTarget) capture of document.body so the
 * sibling Shadow DOM overlay canvas is excluded by Chromium's compositor, preventing
 * hall-of-mirrors recursive feedback while streaming live 60fps webpage updates.
 */
export class ElementCaptureAdapter {
  private stream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;
  private savedBodyStyles: SavedBodyStyles | null = null;
  private trackEndedHandler: (() => void) | null = null;
  private activeTrack: RestrictableVideoTrack | null = null;
  private lastAppliedResolution: PhysicalResolution | null = null;
  private resizeThrottleTimer: number | null = null;

  public static isSupported(): boolean {
    const win = window as WindowWithElementCapture;
    return (
      typeof win.RestrictionTarget?.fromElement === 'function' &&
      typeof navigator.mediaDevices?.getDisplayMedia === 'function'
    );
  }

  public isActive(): boolean {
    return Boolean(this.stream && this.activeTrack && this.activeTrack.readyState === 'live');
  }

  /**
   * Starts clean compositor-level capture of document.body and returns a playing
   * offscreen HTMLVideoElement ready to bind to CurtainEngine.setSource().
   */
  public async start(onEnded?: () => void): Promise<HTMLVideoElement> {
    if (!ElementCaptureAdapter.isSupported()) {
      throw new CaptureUnsupportedError();
    }

    if (this.isActive() && this.video) {
      return this.video;
    }

    this.stop();

    const body = document.body;
    if (!body) {
      throw new Error('Cannot start curtain capture before document.body exists.');
    }

    this.prepareBodyStackingContext(body);

    try {
      const win = window as WindowWithElementCapture;
      const restrictionTarget = await win.RestrictionTarget!.fromElement(body);

      const initialResolution = this.getViewportPhysicalResolution();
      const captureOptions = {
        preferCurrentTab: true,
        selfBrowserSurface: 'include',
        video: buildVideoTrackConstraints(initialResolution),
        audio: false,
      } as DisplayMediaStreamOptions;

      const stream = await navigator.mediaDevices.getDisplayMedia(captureOptions);
      const [track] = stream.getVideoTracks() as RestrictableVideoTrack[];

      if (!track) {
        this.stopTracks(stream);
        throw new Error('No video track was returned from tab capture.');
      }

      if (typeof track.restrictTo !== 'function') {
        this.stopTracks(stream);
        throw new CaptureUnsupportedError(
          'BrowserDisplayMediaTrack.restrictTo() is unavailable in this browser version.',
        );
      }

      await track.restrictTo(restrictionTarget);

      this.stream = stream;
      this.activeTrack = track;

      // Re-apply physical pixel constraints after restrictTo() so Chromium keeps native
      // DPR sharpness on the restricted surface rather than falling back to 1x CSS pixels.
      await this.applyPhysicalResolutionConstraints(track, true);

      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.autoplay = true;
      video.srcObject = stream;

      await this.waitForVideoPlayback(video);

      this.video = video;
      this.trackEndedHandler = () => {
        this.stop();
        onEnded?.();
      };
      track.addEventListener('ended', this.trackEndedHandler, { once: true });

      return video;
    } catch (error) {
      this.stop();
      throw this.classifyCaptureError(error);
    }
  }

  /**
   * Schedules a throttled track.applyConstraints() update to match the current
   * physical viewport resolution (CSS size * devicePixelRatio) after window or DPR resizes.
   */
  public syncResolution(): void {
    if (!this.isActive() || !this.activeTrack) return;
    if (this.resizeThrottleTimer !== null) return;

    this.resizeThrottleTimer = window.setTimeout(() => {
      this.resizeThrottleTimer = null;
      if (this.isActive() && this.activeTrack) {
        void this.applyPhysicalResolutionConstraints(this.activeTrack, false);
      }
    }, RESIZE_CONSTRAINT_THROTTLE_MS);
  }

  /**
   * Stops capture tracks, releases the offscreen video element, and restores document.body styles.
   */
  public stop(): void {
    if (this.resizeThrottleTimer !== null) {
      window.clearTimeout(this.resizeThrottleTimer);
      this.resizeThrottleTimer = null;
    }
    this.lastAppliedResolution = null;

    if (this.activeTrack && this.trackEndedHandler) {
      this.activeTrack.removeEventListener('ended', this.trackEndedHandler);
    }
    this.trackEndedHandler = null;
    this.activeTrack = null;

    if (this.stream) {
      this.stopTracks(this.stream);
      this.stream = null;
    }

    if (this.video) {
      this.video.pause();
      this.video.srcObject = null;
      this.video = null;
    }

    this.restoreBodyStyles();
  }

  private getViewportPhysicalResolution(): PhysicalResolution {
    return computePhysicalResolution(
      window.innerWidth,
      window.innerHeight,
      window.devicePixelRatio || 1,
    );
  }

  private async applyPhysicalResolutionConstraints(
    track: RestrictableVideoTrack,
    force: boolean,
  ): Promise<void> {
    if (this.activeTrack !== track || track.readyState !== 'live') return;

    const target = this.getViewportPhysicalResolution();
    if (
      !force &&
      this.lastAppliedResolution &&
      this.lastAppliedResolution.width === target.width &&
      this.lastAppliedResolution.height === target.height
    ) {
      return;
    }

    if ('contentHint' in track && track.contentHint !== 'detail') {
      try {
        // Hint Chromium to preserve crisp text/edge detail over motion smoothness.
        track.contentHint = 'detail';
      } catch {
        // Ignore if contentHint is not writable in this browser.
      }
    }

    if (typeof track.applyConstraints !== 'function') return;

    try {
      await track.applyConstraints(buildVideoTrackConstraints(target));
      if (this.activeTrack === track) {
        this.lastAppliedResolution = target;
      }
    } catch {
      // Keep the active stream running even if a browser rejects dynamic constraint updates.
    }
  }

  private prepareBodyStackingContext(body: HTMLElement): void {
    const root = document.documentElement;
    const initialScrollX = window.scrollX;
    const initialScrollY = window.scrollY;

    this.savedBodyStyles = {
      isolation: body.style.isolation,
      backgroundColor: body.style.backgroundColor,
      position: body.style.position,
      height: body.style.height,
      boxSizing: body.style.boxSizing,
      overflowX: body.style.overflowX,
      overflowY: body.style.overflowY,
      rootBackgroundColor: root.style.backgroundColor,
      rootOverflow: root.style.overflow,
      rootHeight: root.style.height,
    };

    const rootStyle = getComputedStyle(root);
    const bodyStyle = getComputedStyle(body);

    const rootHasBgColor = !this.isTransparentColor(rootStyle.backgroundColor);
    const rootHasBgImage = rootStyle.backgroundImage !== '' && rootStyle.backgroundImage !== 'none';
    const rootHasBackground = rootHasBgColor || rootHasBgImage;

    const bodyHasBgColor = !this.isTransparentColor(bodyStyle.backgroundColor);
    const bodyHasBgImage = bodyStyle.backgroundImage !== '' && bodyStyle.backgroundImage !== 'none';
    const bodyHasBackground = bodyHasBgColor || bodyHasBgImage;

    const resolvedOverflow = resolveBodyCaptureOverflow({
      rootOverflowX: rootStyle.overflowX,
      rootOverflowY: rootStyle.overflowY,
      bodyOverflowX: bodyStyle.overflowX,
      bodyOverflowY: bodyStyle.overflowY,
    });
    const bodyMarginTop = Number.parseFloat(bodyStyle.marginTop) || 0;
    const bodyMarginBottom = Number.parseFloat(bodyStyle.marginBottom) || 0;
    const verticalMargin = bodyMarginTop + bodyMarginBottom;

    // Use isolation: isolate (never transform) so Element Capture forms an isolated
    // stacking context without breaking position: fixed elements inside the webpage.
    body.style.isolation = 'isolate';

    // Lock <body> to viewport dimensions and move document scrolling inside <body>.
    // Chromium's Element Capture RenderSurface hits a 16,384 device-pixel limit when
    // the RestrictionTarget itself is scrolled far off-origin (e.g., scrollY > 8192px
    // at DPR 2 on YouTube), dropping scrolled quads and leaving only position: fixed
    // headers which then stretch across the full canvas. Keeping <body> pinned at
    // (0, 0, 100vw, 100vh) ensures its RenderSurface never exceeds viewport size.
    root.style.overflow = 'hidden';
    root.style.height = '100%';
    if (bodyStyle.position === 'static') {
      // Ensure out-of-flow position: absolute roots (such as YouTube's <ytd-app>)
      // scroll inside <body> instead of escaping to the non-scrolling <html> box.
      body.style.position = 'relative';
    }
    body.style.boxSizing = 'border-box';
    body.style.height = verticalMargin > 0 ? `calc(100% - ${verticalMargin}px)` : '100%';
    body.style.overflowX = resolvedOverflow.overflowX;
    body.style.overflowY = resolvedOverflow.overflowY;

    // Per CSS Backgrounds spec, when <html> has no background-color or background-image,
    // Chromium propagates <body>'s background to the root canvas and leaves <body>'s own
    // layer transparent. Element Capture only captures <body>, so transparent pixels get
    // flattened to solid black in the video stream. Giving <html> an explicit opaque
    // background stops propagation so <body> paints its own background directly.
    if (!rootHasBackground) {
      root.style.backgroundColor = bodyHasBgColor ? bodyStyle.backgroundColor : '#ffffff';
    }

    if (!bodyHasBackground) {
      body.style.backgroundColor = rootHasBgColor ? rootStyle.backgroundColor : '#ffffff';
    }

    if (initialScrollX !== 0 || initialScrollY !== 0) {
      window.scrollTo(0, 0);
      body.scrollTo(initialScrollX, initialScrollY);
    }
  }

  private restoreBodyStyles(): void {
    if (!this.savedBodyStyles) return;
    const bodyScrollX = document.body?.scrollLeft ?? 0;
    const bodyScrollY = document.body?.scrollTop ?? 0;

    if (document.body) {
      document.body.style.isolation = this.savedBodyStyles.isolation;
      document.body.style.backgroundColor = this.savedBodyStyles.backgroundColor;
      document.body.style.position = this.savedBodyStyles.position;
      document.body.style.height = this.savedBodyStyles.height;
      document.body.style.boxSizing = this.savedBodyStyles.boxSizing;
      document.body.style.overflowX = this.savedBodyStyles.overflowX;
      document.body.style.overflowY = this.savedBodyStyles.overflowY;
    }
    if (document.documentElement) {
      document.documentElement.style.backgroundColor = this.savedBodyStyles.rootBackgroundColor;
      document.documentElement.style.overflow = this.savedBodyStyles.rootOverflow;
      document.documentElement.style.height = this.savedBodyStyles.rootHeight;
    }
    this.savedBodyStyles = null;

    if (bodyScrollX !== 0 || bodyScrollY !== 0) {
      window.scrollTo(bodyScrollX, bodyScrollY);
    }
  }

  private isTransparentColor(color: string): boolean {
    const normalized = color.replace(/\s+/g, '').toLowerCase();
    return (
      normalized === '' ||
      normalized === 'transparent' ||
      normalized === 'rgba(0,0,0,0)' ||
      normalized === 'rgb(0,0,0,0)'
    );
  }

  private stopTracks(stream: MediaStream): void {
    for (const track of stream.getTracks()) {
      track.stop();
    }
  }

  private async waitForVideoPlayback(video: HTMLVideoElement): Promise<void> {
    await video.play();
    if (video.readyState >= 2 && video.videoWidth > 0) return;

    await new Promise<void>((resolve) => {
      const onReady = () => {
        cleanup();
        resolve();
      };
      const timeoutId = window.setTimeout(() => {
        cleanup();
        resolve();
      }, 1500);
      const cleanup = () => {
        window.clearTimeout(timeoutId);
        video.removeEventListener('loadeddata', onReady);
        video.removeEventListener('playing', onReady);
      };
      video.addEventListener('loadeddata', onReady, { once: true });
      video.addEventListener('playing', onReady, { once: true });
    });
  }

  private classifyCaptureError(error: unknown): Error {
    if (
      error instanceof CaptureUnsupportedError ||
      error instanceof CaptureUserGestureRequiredError ||
      error instanceof CaptureCancelledError
    ) {
      return error;
    }

    if (error instanceof DOMException) {
      const msg = error.message.toLowerCase();
      if (
        error.name === 'InvalidStateError' ||
        msg.includes('user gesture') ||
        msg.includes('user activation')
      ) {
        return new CaptureUserGestureRequiredError(error.message);
      }
      if (error.name === 'NotAllowedError' || error.name === 'AbortError') {
        return new CaptureCancelledError(error.message);
      }
    }

    return error instanceof Error ? error : new Error(String(error));
  }
}
