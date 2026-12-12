import { describe, expect, it } from 'vitest';
import { placeSlashMenu } from './slashMenuPlacement';

describe('slash menu placement', () => {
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

  it('fits above the keyboard without crossing the editor frame edge', () => {
    expect(placeSlashMenu(
      { top: 380, right: 100, bottom: 400, left: 80 },
      { top: 120, left: 40, bottom: 700 },
      { width: 256, height: 320 },
      { width: 390, height: 350, left: 90, top: 100 },
    )).toEqual({ left: 62, top: 12, maxHeight: 240, side: 'above' });
  });
});
