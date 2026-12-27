import { CurtainEngine } from '@web-curtain/engine';
import {
  DEFAULT_EXTENSION_SETTINGS,
  type CurtainStatus,
  type ExtensionSettings,
  type RuntimeMessage,
  type TabCurtainState,
} from '../shared/types';
import {
  CaptureCancelledError,
  CaptureUnsupportedError,
  CaptureUserGestureRequiredError,
  ElementCaptureAdapter,
} from './ElementCaptureAdapter';
import { EventBridge } from './EventBridge';
import { OverlayHost } from './OverlayHost';

const GLOBAL_GUARD_KEY = '__webCurtainControllerMounted__';

/**
 * Page-level orchestrator running inside the Manifest V3 content script.
 * Connects ElementCaptureAdapter, OverlayHost, CurtainEngine, and EventBridge,
 * and responds to real-time setting updates from the Extension Popup.
 */
class ContentCurtainController {
  private readonly capture = new ElementCaptureAdapter();
  private readonly overlayHost = new OverlayHost();

  private engine: CurtainEngine | null = null;
  private eventBridge: EventBridge | null = null;
  private settings: ExtensionSettings = { ...DEFAULT_EXTENSION_SETTINGS };
  private activePreset: ExtensionSettings['preset'] = DEFAULT_EXTENSION_SETTINGS.preset;
  private status: CurtainStatus = 'off';
  private lastError: string | undefined;

  public mountListeners(): void {
    chrome.runtime.onMessage.addListener(
      (message: RuntimeMessage, _sender, sendResponse: (response: unknown) => void) => {
        void this.handleMessage(message)
          .then((result) => sendResponse(result))
          .catch((err: unknown) => {
            const errorMessage = err instanceof Error ? err.message : String(err);
            sendResponse({
              status: this.status,
              error: errorMessage,
              supported: ElementCaptureAdapter.isSupported(),
            } satisfies TabCurtainState);
          });
        return true;
      },
    );

    window.addEventListener('pagehide', () => {
      this.disable();
    });
  }

  private async handleMessage(message: RuntimeMessage): Promise<TabCurtainState> {
    switch (message.type) {
      case 'CURTAIN_GET_STATUS':
        return this.getStateSnapshot();

      case 'CURTAIN_ENABLE':
        this.settings = { ...this.settings, ...message.settings };
        await this.enable();
        return this.getStateSnapshot();

      case 'CURTAIN_DISABLE':
        this.disable();
        return this.getStateSnapshot();

      case 'CURTAIN_UPDATE_SETTINGS':
        this.settings = { ...this.settings, ...message.settings };
        this.applySettingsLive();
        return this.getStateSnapshot();

      case 'CURTAIN_TRIGGER_GUST':
        this.engine?.triggerGust(message.strength ?? 3.6);
        return this.getStateSnapshot();

      case 'CURTAIN_RESET_CLOTH':
        this.engine?.reset();
        return this.getStateSnapshot();

      default:
        return this.getStateSnapshot();
    }
  }

  private getStateSnapshot(): TabCurtainState {
    return {
      status: this.status,
      error: this.lastError,
      supported: ElementCaptureAdapter.isSupported(),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    };
  }

  private async enable(): Promise<void> {
    if (this.status === 'active') {
      this.applySettingsLive();
      return;
    }

    if (!ElementCaptureAdapter.isSupported()) {
      const err = new CaptureUnsupportedError();
      this.setStatus('error', err.message);
      return;
    }

    this.setStatus('authorizing');

    const stage = this.overlayHost.mount(() => {
      this.engine?.resize();
      this.capture.syncResolution();
    });
    // Keep page interactive until capture stream is live.
    this.overlayHost.setPassthrough(true);

    try {
      const video = await this.capture.start(() => {
        this.disable();
      });
      this.mountEngineWithVideo(stage, video);
    } catch (error) {
      if (error instanceof CaptureUserGestureRequiredError) {
        // Fallback: prompt for a direct page click to obtain transient user activation.
        this.overlayHost.showCapturePrompt(
          () => {
            void this.authorizeFromDirectClick(stage);
          },
          () => {
            this.disable();
          },
        );
        return;
      }

      if (error instanceof CaptureCancelledError) {
        this.disable();
        return;
      }

      const msg = error instanceof Error ? error.message : String(error);
      this.teardownResources();
      this.setStatus('error', msg);
    }
  }

  private async authorizeFromDirectClick(stage: HTMLDivElement): Promise<void> {
    try {
      const video = await this.capture.start(() => {
        this.disable();
      });
      this.mountEngineWithVideo(stage, video);
    } catch (error) {
      if (error instanceof CaptureCancelledError) {
        this.disable();
        return;
      }
      const msg = error instanceof Error ? error.message : String(error);
      this.teardownResources();
      this.setStatus('error', msg);
    }
  }

  private mountEngineWithVideo(stage: HTMLDivElement, video: HTMLVideoElement): void {
    const engine = new CurtainEngine({
      container: stage,
      preset: this.settings.preset,
      fitScale: 1.0,
      enablePointerInteraction: false,
      physics: {
        windStrength: this.settings.windStrength,
        gravity: this.settings.gravity,
        dailyRestoreStiffness: this.settings.dailyRestoreStiffness,
      },
      material: {
        shadingStrength: this.settings.shadingStrength,
        foldAoStrength: this.settings.foldAoStrength,
        sheenStrength: this.settings.sheenStrength,
        opacity: this.settings.opacity,
      },
    });
    engine.setSource(video);
    engine.setPokeStrength(this.settings.pokeStrength);
    engine.resize();

    const canvas = engine.getCanvas();
    if (!canvas) {
      engine.destroy();
      this.teardownResources();
      this.setStatus('error', 'Failed to create WebGL2 canvas inside Shadow DOM overlay.');
      return;
    }

    const eventBridge = new EventBridge(engine, this.overlayHost, canvas, {
      interactionPriority: this.settings.interactionPriority,
      enableHoverWake: this.settings.enableHoverWake,
      enableScrollRipple: this.settings.enableScrollRipple,
      pokeStrength: this.settings.pokeStrength,
    });
    eventBridge.attach();

    this.engine = engine;
    this.eventBridge = eventBridge;
    this.activePreset = this.settings.preset;
    this.setStatus('active');
  }

  private applySettingsLive(): void {
    if (!this.engine) return;

    if (this.settings.preset !== this.activePreset) {
      this.engine.setPreset(this.settings.preset);
      this.activePreset = this.settings.preset;
    }

    this.engine.updatePhysics({
      windStrength: this.settings.windStrength,
      gravity: this.settings.gravity,
      dailyRestoreStiffness: this.settings.dailyRestoreStiffness,
    });
    this.engine.updateMaterial({
      shadingStrength: this.settings.shadingStrength,
      foldAoStrength: this.settings.foldAoStrength,
      sheenStrength: this.settings.sheenStrength,
      opacity: this.settings.opacity,
    });
    this.engine.setPokeStrength(this.settings.pokeStrength);

    this.eventBridge?.updateConfig({
      interactionPriority: this.settings.interactionPriority,
      enableHoverWake: this.settings.enableHoverWake,
      enableScrollRipple: this.settings.enableScrollRipple,
      pokeStrength: this.settings.pokeStrength,
    });
  }

  private disable(): void {
    this.teardownResources();
    this.setStatus('off');
  }

  private teardownResources(): void {
    if (this.eventBridge) {
      this.eventBridge.detach();
      this.eventBridge = null;
    }
    if (this.engine) {
      this.engine.destroy();
      this.engine = null;
    }
    this.capture.stop();
    this.overlayHost.unmount();
  }

  private setStatus(status: CurtainStatus, error?: string): void {
    this.status = status;
    this.lastError = error;

    try {
      void chrome.runtime.sendMessage({
        type: 'CURTAIN_STATUS_CHANGED',
        status,
        error,
      } satisfies RuntimeMessage);
    } catch {
      // Ignore if extension context was invalidated during reload.
    }
  }
}

// Guard against duplicate listener registration if injected programmatically.
const globalWindow = window as unknown as Record<string, unknown>;
if (!globalWindow[GLOBAL_GUARD_KEY]) {
  globalWindow[GLOBAL_GUARD_KEY] = true;
  const controller = new ContentCurtainController();
  controller.mountListeners();
}
