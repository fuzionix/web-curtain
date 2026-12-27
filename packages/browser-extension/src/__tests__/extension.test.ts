import { describe, expect, it } from 'vitest';
import {
  buildVideoTrackConstraints,
  computePhysicalResolution,
  resolveBodyCaptureOverflow,
} from '../content/ElementCaptureAdapter';
import { uvToViewportCoords } from '../content/EventBridge';
import { createSettingsForPreset } from '../shared/types';

describe('uvToViewportCoords', () => {
  it('maps normalized UVs accurately across dynamic viewport widths', () => {
    expect(uvToViewportCoords(0.5, 0.5, 1440, 900)).toEqual({ x: 720, y: 450 });
    expect(uvToViewportCoords(0.5, 0.5, 800, 900)).toEqual({ x: 400, y: 450 });
  });

  it('clamps out-of-range UV boundaries safely inside the viewport', () => {
    expect(uvToViewportCoords(-0.2, 1.5, 1280, 720)).toEqual({ x: 0, y: 719 });
    expect(uvToViewportCoords(1.0, 0.0, 1280, 720)).toEqual({ x: 1279, y: 0 });
  });
});

describe('createSettingsForPreset', () => {
  it('populates distinct physics and material values per fabric preset while preserving interaction preferences', () => {
    const silk = createSettingsForPreset('silk', {
      interactionPriority: 'page',
      enableHoverWake: false,
      pokeStrength: 5.0,
    });
    const velvet = createSettingsForPreset('velvet', silk);
    const sheer = createSettingsForPreset('sheer', velvet);

    expect(velvet.interactionPriority).toBe('page');
    expect(velvet.enableHoverWake).toBe(false);
    expect(velvet.pokeStrength).toBe(5.0);

    expect(sheer.opacity).toBeLessThan(1.0);
    expect(sheer.windStrength).toBeGreaterThan(velvet.windStrength);
  });
});

describe('ElementCaptureAdapter resolution helpers', () => {
  it('computes rounded physical pixel dimensions for integer and fractional DPR', () => {
    expect(computePhysicalResolution(1440, 900, 2)).toEqual({ width: 2880, height: 1800 });
    expect(computePhysicalResolution(1536, 864, 1.25)).toEqual({ width: 1920, height: 1080 });
    expect(computePhysicalResolution(1280, 720, 1.5)).toEqual({ width: 1920, height: 1080 });
  });

  it('guards against invalid DPR or zero viewport dimensions', () => {
    expect(computePhysicalResolution(0, 0, 2)).toEqual({ width: 1, height: 1 });
    expect(computePhysicalResolution(1280, 720, 0)).toEqual({ width: 1280, height: 720 });
    expect(computePhysicalResolution(1280, 720, Number.NaN)).toEqual({ width: 1280, height: 720 });
  });

  it('builds ideal resolution constraints with 60fps target', () => {
    expect(buildVideoTrackConstraints({ width: 2560, height: 1440 })).toEqual({
      width: { ideal: 2560 },
      height: { ideal: 1440 },
      frameRate: { ideal: 60, max: 60 },
    });
  });
});

describe('resolveBodyCaptureOverflow', () => {
  it('defaults to auto scrolling when neither html nor body restricts overflow', () => {
    expect(
      resolveBodyCaptureOverflow({
        rootOverflowX: 'visible',
        rootOverflowY: 'visible',
        bodyOverflowX: 'visible',
        bodyOverflowY: 'visible',
      }),
    ).toEqual({ overflowX: 'auto', overflowY: 'auto' });
  });

  it('preserves explicit scroll gutter such as YouTube body overflow-y: scroll', () => {
    expect(
      resolveBodyCaptureOverflow({
        rootOverflowX: 'visible',
        rootOverflowY: 'visible',
        bodyOverflowX: 'hidden',
        bodyOverflowY: 'scroll',
      }),
    ).toEqual({ overflowX: 'hidden', overflowY: 'scroll' });
  });

  it('preserves hidden/clip axes so non-scrolling web apps do not gain scrollbars', () => {
    expect(
      resolveBodyCaptureOverflow({
        rootOverflowX: 'hidden',
        rootOverflowY: 'clip',
        bodyOverflowX: 'visible',
        bodyOverflowY: 'visible',
      }),
    ).toEqual({ overflowX: 'hidden', overflowY: 'hidden' });
  });
});
