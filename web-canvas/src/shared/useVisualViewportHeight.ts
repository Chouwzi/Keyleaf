import { useEffect } from 'react';

export const VIEWPORT_HEIGHT_CSS_VAR = '--vn-viewport-height';

export function resolveVisualViewportHeightCss(
  win?: Pick<Window, 'visualViewport'> | null,
): string {
  const height = win?.visualViewport?.height;
  if (typeof height === 'number' && Number.isFinite(height) && height > 0) {
    const rounded = Math.round(height * 100) / 100;
    return `${rounded}px`;
  }
  return '100dvh';
}

export function syncVisualViewportHeight(
  win?: Window | null,
  doc?: Document | null,
): () => void {
  const targetWin = win ?? (typeof window !== 'undefined' ? window : null);
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : null);
  if (!targetWin || !targetDoc?.documentElement) {
    return () => {};
  }

  const rootStyle = targetDoc.documentElement.style;
  const applyHeight = () => {
    rootStyle.setProperty(
      VIEWPORT_HEIGHT_CSS_VAR,
      resolveVisualViewportHeightCss(targetWin),
    );
  };

  applyHeight();

  const vv = targetWin.visualViewport;
  vv?.addEventListener('resize', applyHeight);
  vv?.addEventListener('scroll', applyHeight);
  targetWin.addEventListener('resize', applyHeight);
  targetWin.addEventListener('orientationchange', applyHeight);

  return () => {
    vv?.removeEventListener('resize', applyHeight);
    vv?.removeEventListener('scroll', applyHeight);
    targetWin.removeEventListener('resize', applyHeight);
    targetWin.removeEventListener('orientationchange', applyHeight);
    rootStyle.removeProperty(VIEWPORT_HEIGHT_CSS_VAR);
  };
}

export function useVisualViewportHeight(): void {
  useEffect(() => syncVisualViewportHeight(), []);
}
