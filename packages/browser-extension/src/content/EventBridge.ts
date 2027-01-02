import type { ClothRaycastHit, CurtainEngine } from '@web-curtain/engine';
import type { InteractionPriority } from '../shared/types';
import type { OverlayHost } from './OverlayHost';

export interface EventBridgeConfig {
  interactionPriority: InteractionPriority;
  enableHoverWake: boolean;
  enableScrollRipple: boolean;
  pokeStrength: number;
}

interface PointerSession {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startTimeMs: number;
  initialHit: ClothRaycastHit;
  dragging: boolean;
}

const DRAG_THRESHOLD_PX = 6;
const CLICK_MAX_DURATION_MS = 260;
const GRAB_LIFT_Z = 0.08;
const GRAB_ARCH_LIFT_Z = 0.28;
const MAX_GRAB_Z = 0.45;
const HOVER_CURSOR_THROTTLE_MS = 65;

/**
 * Maps reverse-interpolated cloth texture coordinates (u, v) in [0, 1]^2
 * back into live browser viewport coordinates for DOM hit-testing.
 */
export function uvToViewportCoords(
  u: number,
  v: number,
  viewportWidth: number,
  viewportHeight: number,
): { x: number; y: number } {
  const clampedU = Math.min(1, Math.max(0, u));
  const clampedV = Math.min(1, Math.max(0, v));
  const maxX = Math.max(0, viewportWidth - 1);
  const maxY = Math.max(0, viewportHeight - 1);
  return {
    x: Math.min(maxX, clampedU * viewportWidth),
    y: Math.min(maxY, clampedV * viewportHeight),
  };
}

/**
 * Bridges pointer and wheel input between the deformed WebGL2 cloth canvas and the
 * underlying live DOM using 3D raycast -> UV reverse mapping, gesture discrimination,
 * cursor mirroring, scroll ripples, and Alt-key temporary passthrough.
 */
export class EventBridge {
  private readonly engine: CurtainEngine;
  private readonly overlayHost: OverlayHost;
  private readonly canvas: HTMLCanvasElement;
  private config: EventBridgeConfig;

  private activePointer: PointerSession | null = null;
  private lastHoverClient: { x: number; y: number; timeMs: number } | null = null;
  private lastCursorSyncMs = 0;
  private altHeld = false;
  private attached = false;

  constructor(
    engine: CurtainEngine,
    overlayHost: OverlayHost,
    canvas: HTMLCanvasElement,
    config: EventBridgeConfig,
  ) {
    this.engine = engine;
    this.overlayHost = overlayHost;
    this.canvas = canvas;
    this.config = { ...config };
  }

  public attach(): void {
    if (this.attached) return;
    this.attached = true;

    this.canvas.style.cursor = 'grab';
    this.canvas.addEventListener('pointerdown', this.handlePointerDown);
    this.canvas.addEventListener('pointermove', this.handlePointerMove);
    this.canvas.addEventListener('pointerup', this.handlePointerUp);
    this.canvas.addEventListener('pointercancel', this.handlePointerUp);
    this.canvas.addEventListener('pointerleave', this.handlePointerLeave);
    this.canvas.addEventListener('wheel', this.handleWheel, { passive: false });

    window.addEventListener('keydown', this.handleKeyDown, true);
    window.addEventListener('keyup', this.handleKeyUp, true);
    window.addEventListener('blur', this.handleWindowBlur);

    this.syncPassthroughState();
  }

  public updateConfig(partial: Partial<EventBridgeConfig>): void {
    this.config = { ...this.config, ...partial };
    this.syncPassthroughState();
  }

  public detach(): void {
    if (!this.attached) return;
    this.attached = false;

    this.canvas.removeEventListener('pointerdown', this.handlePointerDown);
    this.canvas.removeEventListener('pointermove', this.handlePointerMove);
    this.canvas.removeEventListener('pointerup', this.handlePointerUp);
    this.canvas.removeEventListener('pointercancel', this.handlePointerUp);
    this.canvas.removeEventListener('pointerleave', this.handlePointerLeave);
    this.canvas.removeEventListener('wheel', this.handleWheel);

    window.removeEventListener('keydown', this.handleKeyDown, true);
    window.removeEventListener('keyup', this.handleKeyUp, true);
    window.removeEventListener('blur', this.handleWindowBlur);

    this.activePointer = null;
    this.lastHoverClient = null;
    this.altHeld = false;
    this.overlayHost.setStatusHint(null);
  }

  private syncPassthroughState(): void {
    const passthrough = this.altHeld || this.config.interactionPriority === 'page';
    this.overlayHost.setPassthrough(passthrough);

    if (this.altHeld) {
      this.overlayHost.setStatusHint('Page Passthrough (Alt held)');
    } else {
      this.overlayHost.setStatusHint(null);
    }
  }

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Alt' && !this.altHeld) {
      this.altHeld = true;
      if (this.activePointer?.dragging) {
        this.engine.releaseGrab();
        this.activePointer = null;
      }
      this.syncPassthroughState();
    }
  };

  private readonly handleKeyUp = (event: KeyboardEvent): void => {
    if (event.key === 'Alt' && this.altHeld) {
      this.altHeld = false;
      this.syncPassthroughState();
    }
  };

  private readonly handleWindowBlur = (): void => {
    if (this.altHeld) {
      this.altHeld = false;
      this.syncPassthroughState();
    }
  };

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;

    const hit = this.engine.raycastClientPoint(event.clientX, event.clientY);
    if (!hit) return;

    this.canvas.setPointerCapture(event.pointerId);
    this.activePointer = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startTimeMs: performance.now(),
      initialHit: hit,
      dragging: false,
    };
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    if (this.activePointer && this.activePointer.pointerId === event.pointerId) {
      const distPx = Math.hypot(
        event.clientX - this.activePointer.startClientX,
        event.clientY - this.activePointer.startClientY,
      );

      if (!this.activePointer.dragging && distPx >= DRAG_THRESHOLD_PX) {
        this.activePointer.dragging = true;
        this.engine.startGrab(this.activePointer.initialHit.worldPos);
        this.canvas.style.cursor = 'grabbing';
      }

      if (this.activePointer.dragging) {
        // Dynamically arch the dragged cloth forward as peel distance grows to keep
        // folded layers cleanly separated from the resting sheet behind them.
        const viewportRef = Math.max(1, Math.min(window.innerWidth, window.innerHeight));
        const dragRatio = Math.min(1, distPx / (viewportRef * 0.45));
        const targetZ = Math.min(
          MAX_GRAB_Z,
          this.activePointer.initialHit.worldPos.z + GRAB_LIFT_Z + dragRatio * GRAB_ARCH_LIFT_Z,
        );
        const worldPos = this.engine.unprojectClientToZPlane(event.clientX, event.clientY, targetZ);
        if (worldPos) {
          this.engine.moveGrab(worldPos);
        }
      }
      return;
    }

    const nowMs = performance.now();

    // Subtle pointer air wake when moving rapidly across the cloth.
    if (this.config.enableHoverWake && event.buttons === 0) {
      if (this.lastHoverClient) {
        const dtSec = Math.max(0.008, (nowMs - this.lastHoverClient.timeMs) / 1000);
        const dx = event.clientX - this.lastHoverClient.x;
        const dy = event.clientY - this.lastHoverClient.y;
        const speedPxPerSec = Math.hypot(dx, dy) / dtSec;

        if (speedPxPerSec > 260) {
          const hit = this.engine.raycastClientPoint(event.clientX, event.clientY);
          if (hit) {
            const wakeScale = Math.min(1.0, (speedPxPerSec - 260) / 1800);
            const len = Math.hypot(dx, dy) || 1;
            this.engine.applyImpulse(
              hit.worldPos,
              {
                x: (dx / len) * wakeScale * 0.42,
                y: -(dy / len) * wakeScale * 0.42,
                z: -wakeScale * 0.55,
              },
              0.24,
            );
          }
        }
      }
      this.lastHoverClient = { x: event.clientX, y: event.clientY, timeMs: nowMs };
    }

    // Throttled cursor style mirroring so links and text fields remain discoverable through cloth folds.
    if (nowMs - this.lastCursorSyncMs >= HOVER_CURSOR_THROTTLE_MS) {
      this.lastCursorSyncMs = nowMs;
      const hit = this.engine.raycastClientPoint(event.clientX, event.clientY);
      if (hit) {
        const target = this.elementFromPointAtUV(hit.u, hit.v);
        if (target) {
          const domCursor = getComputedStyle(target).cursor;
          this.canvas.style.cursor =
            domCursor && domCursor !== 'auto' && domCursor !== 'default' ? domCursor : 'grab';
        }
      }
    }
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    if (!this.activePointer || this.activePointer.pointerId !== event.pointerId) return;

    const session = this.activePointer;
    this.activePointer = null;

    if (this.canvas.hasPointerCapture(event.pointerId)) {
      this.canvas.releasePointerCapture(event.pointerId);
    }
    this.canvas.style.cursor = 'grab';

    if (session.dragging) {
      this.engine.releaseGrab();
      return;
    }

    // Short click/tap: poke the cloth for tactile ripple and forward reverse-mapped DOM click.
    if (performance.now() - session.startTimeMs <= CLICK_MAX_DURATION_MS) {
      const hit =
        this.engine.raycastClientPoint(event.clientX, event.clientY) ?? session.initialHit;
      this.engine.poke(hit.worldPos, this.config.pokeStrength);
      this.dispatchDomClickAtUV(hit.u, hit.v, event);
    }
  };

  private readonly handlePointerLeave = (): void => {
    this.lastHoverClient = null;
  };

  private readonly handleWheel = (event: WheelEvent): void => {
    event.preventDefault();

    const hit = this.engine.raycastClientPoint(event.clientX, event.clientY);
    const u = hit ? hit.u : event.clientX / Math.max(1, window.innerWidth);
    const v = hit ? hit.v : event.clientY / Math.max(1, window.innerHeight);

    const target = this.elementFromPointAtUV(u, v);
    const scrollContainer = this.findScrollableAncestor(target, event.deltaX, event.deltaY);

    if (scrollContainer) {
      scrollContainer.scrollBy({ left: event.deltaX, top: event.deltaY, behavior: 'auto' });
    } else if (document.body && this.isElementScrollable(document.body, event.deltaX, event.deltaY)) {
      document.body.scrollBy({ left: event.deltaX, top: event.deltaY, behavior: 'auto' });
    } else {
      window.scrollBy({ left: event.deltaX, top: event.deltaY, behavior: 'auto' });
    }

    // Couple scroll inertia into a subtle opposing vertical cloth ripple.
    if (this.config.enableScrollRipple && hit) {
      const clampedDeltaY = Math.max(-180, Math.min(180, event.deltaY));
      const impulseY = (clampedDeltaY / 180) * 1.15;
      const impulseZ = -Math.abs(clampedDeltaY / 180) * 0.45;
      this.engine.applyImpulse(hit.worldPos, { x: 0, y: impulseY, z: impulseZ }, 0.48);
    }
  };

  private elementFromPointAtUV(u: number, v: number): Element | null {
    const { x, y } = uvToViewportCoords(u, v, window.innerWidth, window.innerHeight);
    const wasPassthrough = this.overlayHost.isPassthrough();

    if (!wasPassthrough) {
      this.overlayHost.setPassthrough(true);
    }
    try {
      return document.elementFromPoint(x, y);
    } finally {
      if (!wasPassthrough) {
        this.overlayHost.setPassthrough(false);
      }
    }
  }

  private dispatchDomClickAtUV(u: number, v: number, sourceEvent: PointerEvent): void {
    const { x, y } = uvToViewportCoords(u, v, window.innerWidth, window.innerHeight);
    const target = this.elementFromPointAtUV(u, v);
    if (!target || !(target instanceof Element)) return;

    const eventInit: MouseEventInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: sourceEvent.screenX,
      screenY: sourceEvent.screenY,
      button: 0,
      buttons: 1,
      ctrlKey: sourceEvent.ctrlKey,
      shiftKey: sourceEvent.shiftKey,
      altKey: sourceEvent.altKey,
      metaKey: sourceEvent.metaKey,
    };

    target.dispatchEvent(new MouseEvent('mousedown', eventInit));
    if (target instanceof HTMLElement && this.isFocusableElement(target)) {
      target.focus({ preventScroll: true });
    }
    target.dispatchEvent(new MouseEvent('mouseup', { ...eventInit, buttons: 0 }));
    target.dispatchEvent(new MouseEvent('click', { ...eventInit, buttons: 0 }));
  }

  private isFocusableElement(el: HTMLElement): boolean {
    const tag = el.tagName;
    return (
      tag === 'INPUT' ||
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      tag === 'BUTTON' ||
      tag === 'A' ||
      el.isContentEditable ||
      el.tabIndex >= 0
    );
  }

  private isElementScrollable(
    el: HTMLElement | null,
    deltaX: number,
    deltaY: number,
  ): boolean {
    if (!el) return false;
    const style = getComputedStyle(el);
    const canScrollY =
      Math.abs(deltaY) > 0 &&
      (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
      el.scrollHeight > el.clientHeight + 1;

    const canScrollX =
      Math.abs(deltaX) > 0 &&
      (style.overflowX === 'auto' || style.overflowX === 'scroll') &&
      el.scrollWidth > el.clientWidth + 1;

    return canScrollY || canScrollX;
  }

  private findScrollableAncestor(
    startEl: Element | null,
    deltaX: number,
    deltaY: number,
  ): HTMLElement | null {
    let current = startEl instanceof HTMLElement ? startEl : startEl?.parentElement ?? null;

    // Include document.body because ElementCaptureAdapter turns <body> into the
    // viewport-sized scroll container while capture is active.
    while (current && current !== document.documentElement) {
      if (this.isElementScrollable(current, deltaX, deltaY)) {
        return current;
      }
      current = current.parentElement;
    }

    return null;
  }
}
