import { describe, expect, it } from 'vitest';
import {
  measureSlashMenuNaturalHeight,
  placeSlashMenu,
  resolveSlashMenuAnchor,
} from './slashMenuPlacement';

describe('slash menu placement', () => {
  it('falls back from empty caret coordinates to the editable surface below note metadata', () => {
    expect(resolveSlashMenuAnchor(
      { top: 340, left: 48, width: 1184, height: 400 },
      { top: 180, left: 32, width: 1216, height: 600 },
      { top: 120, left: 24 },
    )).toEqual({ top: 340, bottom: 341, left: 48, right: 49 });
  });

  it('includes borders when measuring natural height to avoid a two-pixel overflow', () => {
    const height = measureSlashMenuNaturalHeight(348, 350, 348, 348);
    expect(height).toBe(350);
    expect(placeSlashMenu(
      { top: 200, right: 120, bottom: 220, left: 100 },
      { top: 80, left: 40, bottom: 780 },
      { width: 256, height },
      { width: 1280, height: 800 },
    ).maxHeight).toBe(height);
  });

  it('anchors below the caret while keeping the menu inside the viewport', () => {
    expect(placeSlashMenu(
      { top: 200, right: 120, bottom: 220, left: 100 },
      { top: 80, left: 40 },
      { width: 256, height: 320 },
      { width: 1280, height: 800 },
    )).toEqual({ left: 60, top: 148, maxHeight: 320, side: 'below' });
  });

  it('flips above the caret and clamps to the viewport on a narrow screen', () => {
    expect(placeSlashMenu(
      { top: 790, right: 400, bottom: 812, left: 370 },
      { top: 64, left: 360 },
      { width: 256, height: 320 },
      { width: 390, height: 844 },
    )).toEqual({ left: -238, top: 398, maxHeight: 320, side: 'above' });
  });

  it('keeps an upward menu below the formatting bar', () => {
    const placement = placeSlashMenu(
      { top: 380, bottom: 400, left: 180, right: 180 },
      { top: 80, left: 100, bottom: 460, contentTop: 160 },
      { width: 256, height: 350 },
      { width: 800, height: 460 },
    );
    expect(placement).toEqual({ side: 'above', top: 92, left: 80, maxHeight: 200 });
  });

  it('fits above the keyboard without crossing the editor frame edge', () => {
    expect(placeSlashMenu(
      { top: 380, right: 100, bottom: 400, left: 80 },
      { top: 120, left: 40, bottom: 700 },
      { width: 256, height: 320 },
      { width: 390, height: 350, left: 90, top: 100 },
    )).toEqual({ left: 62, top: 12, maxHeight: 240, side: 'above' });
  });

  it('leaves room for overlapping actions at the bottom of a compact editor', () => {
    const top = 120;
    const dockTop = 766;
    const placement = placeSlashMenu(
      { top: 650, bottom: 670, left: 20, right: 20 },
      { top, left: 0, bottom: dockTop, contentTop: 160 },
      { width: 256, height: 350 },
      { width: 390, height: 844 },
    );
    expect(placement.side).toBe('above');
    expect(placement.maxHeight).toBe(350);
    expect(top + placement.top + placement.maxHeight).toBeLessThan(dockTop);
  });
});
