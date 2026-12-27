const HOST_ID = 'web-curtain-host';

const SHADOW_STYLES = `
:host {
  all: initial;
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  z-index: 2147483647;
  pointer-events: none;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Inter, sans-serif;
}

.stage {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  pointer-events: auto;
}

.stage.passthrough {
  pointer-events: none;
}

.stage canvas {
  display: block;
  width: 100%;
  height: 100%;
}

.status-pill {
  position: fixed;
  bottom: 16px;
  left: 50%;
  transform: translateX(-50%);
  padding: 6px 12px;
  border-radius: 9999px;
  background: rgba(9, 9, 11, 0.84);
  color: #fafafa;
  border: 1px solid rgba(255, 255, 255, 0.14);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  font-size: 12px;
  font-weight: 500;
  letter-spacing: 0.01em;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
  pointer-events: none;
  opacity: 0;
  transition: opacity 0.16s ease;
}

.status-pill.visible {
  opacity: 1;
}

.auth-backdrop {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(9, 9, 11, 0.42);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  pointer-events: auto;
}

.auth-card {
  width: 340px;
  max-width: calc(100vw - 32px);
  padding: 20px;
  border-radius: 14px;
  background: #09090b;
  color: #fafafa;
  border: 1px solid #27272a;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
}

.auth-title {
  margin: 0 0 6px;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.auth-desc {
  margin: 0 0 16px;
  font-size: 13px;
  line-height: 1.5;
  color: #a1a1aa;
}

.auth-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.auth-btn {
  appearance: none;
  border-radius: 8px;
  padding: 8px 14px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: opacity 0.14s ease, background 0.14s ease;
}

.auth-btn-secondary {
  background: transparent;
  color: #d4d4d8;
  border: 1px solid #27272a;
}

.auth-btn-secondary:hover {
  background: #18181b;
}

.auth-btn-primary {
  background: #fafafa;
  color: #09090b;
  border: 1px solid #fafafa;
}

.auth-btn-primary:hover {
  opacity: 0.9;
}
`;

/**
 * Mounts an isolated Shadow DOM container directly beneath document.documentElement
 * (as a sibling of document.body) so Element Capture excludes it from tab capture.
 * Continuously observes viewport width/height changes for real-time layout sync.
 */
export class OverlayHost {
  private host: HTMLDivElement | null = null;
  private shadow: ShadowRoot | null = null;
  private stage: HTMLDivElement | null = null;
  private statusPill: HTMLDivElement | null = null;
  private authBackdrop: HTMLDivElement | null = null;

  private rootResizeObserver: ResizeObserver | null = null;
  private onResizeCallback: (() => void) | null = null;

  public mount(onViewportResize?: () => void): HTMLDivElement {
    this.unmount();
    this.onResizeCallback = onViewportResize ?? null;

    // Remove any stale host left by a previous extension reload.
    const stale = document.getElementById(HOST_ID);
    if (stale) stale.remove();

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText =
      'position: fixed; inset: 0; width: 100%; height: 100%; z-index: 2147483647; pointer-events: none; margin: 0; padding: 0; border: 0; background: transparent;';

    // Critical: attach to <html> as a sibling of <body>, never inside <body>.
    document.documentElement.appendChild(host);

    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = SHADOW_STYLES;

    const stage = document.createElement('div');
    stage.className = 'stage';

    const statusPill = document.createElement('div');
    statusPill.className = 'status-pill';

    shadow.appendChild(style);
    shadow.appendChild(stage);
    shadow.appendChild(statusPill);

    this.host = host;
    this.shadow = shadow;
    this.stage = stage;
    this.statusPill = statusPill;

    if (typeof ResizeObserver !== 'undefined') {
      this.rootResizeObserver = new ResizeObserver(() => this.notifyViewportResize());
      this.rootResizeObserver.observe(document.documentElement);
      this.rootResizeObserver.observe(stage);
    }
    window.addEventListener('resize', this.notifyViewportResize);
    window.visualViewport?.addEventListener('resize', this.notifyViewportResize);

    return stage;
  }

  public getStage(): HTMLDivElement | null {
    return this.stage;
  }

  public setPassthrough(passthrough: boolean): void {
    if (!this.stage) return;
    this.stage.classList.toggle('passthrough', passthrough);
  }

  public isPassthrough(): boolean {
    return this.stage?.classList.contains('passthrough') ?? false;
  }

  public setStatusHint(text: string | null): void {
    if (!this.statusPill) return;
    if (text) {
      this.statusPill.textContent = text;
      this.statusPill.classList.add('visible');
    } else {
      this.statusPill.classList.remove('visible');
    }
  }

  /**
   * Displays a minimal one-click authorization overlay when getDisplayMedia requires
   * direct transient user activation on the page.
   */
  public showCapturePrompt(onAuthorize: () => void, onCancel: () => void): void {
    if (!this.shadow) return;
    this.hideCapturePrompt();

    const backdrop = document.createElement('div');
    backdrop.className = 'auth-backdrop';

    const card = document.createElement('div');
    card.className = 'auth-card';

    const title = document.createElement('h2');
    title.className = 'auth-title';
    title.textContent = 'Start Web Curtain Capture';

    const desc = document.createElement('p');
    desc.className = 'auth-desc';
    desc.textContent =
      'Click below to grant this tab permission to stream its live surface onto the WebGL2 cloth.';

    const actions = document.createElement('div');
    actions.className = 'auth-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'auth-btn auth-btn-secondary';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => {
      this.hideCapturePrompt();
      onCancel();
    });

    const startBtn = document.createElement('button');
    startBtn.type = 'button';
    startBtn.className = 'auth-btn auth-btn-primary';
    startBtn.textContent = 'Allow & Enable';
    startBtn.addEventListener('click', () => {
      this.hideCapturePrompt();
      onAuthorize();
    });

    actions.appendChild(cancelBtn);
    actions.appendChild(startBtn);
    card.appendChild(title);
    card.appendChild(desc);
    card.appendChild(actions);
    backdrop.appendChild(card);

    this.shadow.appendChild(backdrop);
    this.authBackdrop = backdrop;
  }

  public hideCapturePrompt(): void {
    if (this.authBackdrop) {
      this.authBackdrop.remove();
      this.authBackdrop = null;
    }
  }

  public unmount(): void {
    this.hideCapturePrompt();

    if (this.rootResizeObserver) {
      this.rootResizeObserver.disconnect();
      this.rootResizeObserver = null;
    }
    window.removeEventListener('resize', this.notifyViewportResize);
    window.visualViewport?.removeEventListener('resize', this.notifyViewportResize);

    if (this.host) {
      this.host.remove();
      this.host = null;
    }

    this.shadow = null;
    this.stage = null;
    this.statusPill = null;
    this.onResizeCallback = null;
  }

  private readonly notifyViewportResize = (): void => {
    this.onResizeCallback?.();
  };
}
