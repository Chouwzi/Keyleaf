import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  clampNumber,
  hsvToRgb,
  parseHexColor,
  rgbaToHex,
  rgbToHsv,
  type HsvaColor,
} from '../shared/colorUtils';
import { cn } from './cn';
import { Icon } from './Icon';
import { Tooltip } from './Tooltip';

export interface ColorPickerProps {
  value: string;
  onChange: (hexColor: string) => void;
  title?: string;
  showAlpha?: boolean;
  className?: string;
}

interface EyeDropperLike {
  open(): Promise<{ sRGBHex: string }>;
}

const WHEEL_SIZE = 192;
const RING_THICKNESS = 22;
const RING_RADIUS = (WHEEL_SIZE - RING_THICKNESS) / 2;
const DISC_SIZE = 130;
const DISC_RADIUS = DISC_SIZE / 2;

function hexToHsva(hex: string): HsvaColor {
  const parsed = parseHexColor(hex) ?? { r: 88, g: 35, b: 205, a: 1 };
  const hsv = rgbToHsv(parsed.r, parsed.g, parsed.b);
  return { ...hsv, a: parsed.a };
}

/** Elliptical grid mapping from [0, 100]^2 saturation/value space to a unit circle. */
function svToDiscPoint(s: number, v: number, radius: number): { x: number; y: number } {
  const nx = clampNumber(s, 0, 100) / 50 - 1;
  const ny = 1 - clampNumber(v, 0, 100) / 50;
  const ux = nx * Math.sqrt(Math.max(0, 1 - (ny * ny) / 2));
  const uy = ny * Math.sqrt(Math.max(0, 1 - (nx * nx) / 2));
  return {
    x: radius + ux * (radius - 7),
    y: radius + uy * (radius - 7),
  };
}

/** Inverse elliptical mapping from a clamped point on the disc back to [0, 100]^2 SV. */
function discPointToSv(
  clientX: number,
  clientY: number,
  rect: DOMRect,
): { s: number; v: number } {
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const radius = Math.max(1, rect.width / 2);
  let ux = (clientX - cx) / radius;
  let uy = (clientY - cy) / radius;
  const dist = Math.hypot(ux, uy);
  if (dist > 1) {
    ux /= dist;
    uy /= dist;
  }
  const u2 = ux * ux;
  const v2 = uy * uy;
  const twoSqrt2 = 2 * Math.SQRT2;
  const termX1 = Math.max(0, 2 + u2 - v2 + ux * twoSqrt2);
  const termX2 = Math.max(0, 2 + u2 - v2 - ux * twoSqrt2);
  const termY1 = Math.max(0, 2 - u2 + v2 + uy * twoSqrt2);
  const termY2 = Math.max(0, 2 - u2 + v2 - uy * twoSqrt2);
  const nx = clampNumber(0.5 * Math.sqrt(termX1) - 0.5 * Math.sqrt(termX2), -1, 1);
  const ny = clampNumber(0.5 * Math.sqrt(termY1) - 0.5 * Math.sqrt(termY2), -1, 1);
  return {
    s: clampNumber((nx + 1) * 50, 0, 100),
    v: clampNumber((1 - ny) * 50, 0, 100),
  };
}

export function ColorPicker({
  value,
  onChange,
  title = 'Color Picker',
  showAlpha = true,
  className,
}: ColorPickerProps) {
  const [hsva, setHsva] = useState<HsvaColor>(() => hexToHsva(value));
  const [hexDraft, setHexDraft] = useState<string>(() => {
    const parsed = parseHexColor(value) ?? { r: 88, g: 35, b: 205, a: 1 };
    return rgbaToHex(parsed, { includeAlpha: false });
  });
  const [draggingPart, setDraggingPart] = useState<'hue' | 'sv' | 'alpha' | null>(null);

  const wheelRef = useRef<HTMLDivElement | null>(null);
  const discRef = useRef<HTMLDivElement | null>(null);
  const alphaRef = useRef<HTMLDivElement | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const lastEmittedRef = useRef<string>(value.toLowerCase());

  useEffect(() => {
    const normalized = value.trim().toLowerCase();
    if (normalized === lastEmittedRef.current) return;
    const parsed = parseHexColor(value);
    if (!parsed) return;
    lastEmittedRef.current = normalized;
    const nextHsv = rgbToHsv(parsed.r, parsed.g, parsed.b);
    setHsva((prev) => ({
      h: nextHsv.s < 1 ? prev.h : nextHsv.h,
      s: nextHsv.s,
      v: nextHsv.v,
      a: showAlpha ? parsed.a : 1,
    }));
    setHexDraft(rgbaToHex(parsed, { includeAlpha: false }));
  }, [value, showAlpha]);

  const commitHsva = useCallback(
    (next: HsvaColor) => {
      const clamped: HsvaColor = {
        h: ((next.h % 360) + 360) % 360,
        s: clampNumber(next.s, 0, 100),
        v: clampNumber(next.v, 0, 100),
        a: showAlpha ? clampNumber(next.a, 0, 1) : 1,
      };
      setHsva(clamped);
      const rgb = hsvToRgb(clamped.h, clamped.s, clamped.v);
      const displayHex = rgbaToHex({ ...rgb, a: 1 }, { includeAlpha: false });
      const emittedHex = rgbaToHex({ ...rgb, a: clamped.a }, { includeAlpha: showAlpha });
      setHexDraft(displayHex);
      lastEmittedRef.current = emittedHex.toLowerCase();
      onChange(emittedHex);
    },
    [onChange, showAlpha],
  );

  const rgb = hsvToRgb(hsva.h, hsva.s, hsva.v);
  const pureHueCss = `hsl(${Math.round(hsva.h)}, 100%, 50%)`;
  const solidRgbCss = `rgb(${rgb.r}, ${rgb.g}, ${rgb.b})`;
  const previewRgbaCss = `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${Number(hsva.a.toFixed(3))})`;

  const hueRad = ((hsva.h - 90) * Math.PI) / 180;
  const hueHandleX = WHEEL_SIZE / 2 + RING_RADIUS * Math.cos(hueRad);
  const hueHandleY = WHEEL_SIZE / 2 + RING_RADIUS * Math.sin(hueRad);
  const svHandle = svToDiscPoint(hsva.s, hsva.v, DISC_RADIUS);

  const updateHueFromPoint = useCallback(
    (clientX: number, clientY: number) => {
      const rect = wheelRef.current?.getBoundingClientRect();
      if (!rect) return;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const deg = (Math.atan2(clientY - cy, clientX - cx) * 180) / Math.PI + 90;
      commitHsva({ ...hsva, h: ((deg % 360) + 360) % 360 });
    },
    [commitHsva, hsva],
  );

  const updateSvFromPoint = useCallback(
    (clientX: number, clientY: number) => {
      const rect = discRef.current?.getBoundingClientRect();
      if (!rect) return;
      const { s, v } = discPointToSv(clientX, clientY, rect);
      commitHsva({ ...hsva, s, v });
    },
    [commitHsva, hsva],
  );

  const updateAlphaFromPoint = useCallback(
    (clientX: number) => {
      const rect = alphaRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      const ratio = clampNumber((clientX - rect.left) / rect.width, 0, 1);
      commitHsva({ ...hsva, a: Math.round(ratio * 100) / 100 });
    },
    [commitHsva, hsva],
  );

  const tryCapturePointer = (target: HTMLDivElement, pointerId: number) => {
    try {
      target.setPointerCapture?.(pointerId);
    } catch {
      // Ignore synthetic or non-capturable pointer events
    }
  };

  const handleWheelPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    tryCapturePointer(event.currentTarget, event.pointerId);
    activePointerIdRef.current = event.pointerId;
    setDraggingPart('hue');
    updateHueFromPoint(event.clientX, event.clientY);
  };

  const handleWheelPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (draggingPart !== 'hue') return;
    if (activePointerIdRef.current !== null && event.pointerId !== activePointerIdRef.current) return;
    updateHueFromPoint(event.clientX, event.clientY);
  };

  const handleDiscPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.focus({ preventScroll: true });
    tryCapturePointer(event.currentTarget, event.pointerId);
    activePointerIdRef.current = event.pointerId;
    setDraggingPart('sv');
    updateSvFromPoint(event.clientX, event.clientY);
  };

  const handleDiscPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (draggingPart !== 'sv') return;
    if (activePointerIdRef.current !== null && event.pointerId !== activePointerIdRef.current) return;
    event.stopPropagation();
    updateSvFromPoint(event.clientX, event.clientY);
  };

  const handleAlphaPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    tryCapturePointer(event.currentTarget, event.pointerId);
    activePointerIdRef.current = event.pointerId;
    setDraggingPart('alpha');
    updateAlphaFromPoint(event.clientX);
  };

  const handleAlphaPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (draggingPart !== 'alpha') return;
    if (activePointerIdRef.current !== null && event.pointerId !== activePointerIdRef.current) return;
    updateAlphaFromPoint(event.clientX);
  };

  const finishPointerDrag = useCallback((pointerId?: number) => {
    if (
      pointerId !== undefined &&
      activePointerIdRef.current !== null &&
      activePointerIdRef.current !== pointerId
    ) {
      return;
    }
    activePointerIdRef.current = null;
    setDraggingPart(null);
  }, []);

  const endDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      finishPointerDrag(event.pointerId);
    },
    [finishPointerDrag],
  );

  useEffect(() => {
    if (!draggingPart || typeof window === 'undefined') return;
    const handleWindowBlur = () => finishPointerDrag();
    const handleWindowPointerEnd = (event: PointerEvent) => finishPointerDrag(event.pointerId);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('pointerup', handleWindowPointerEnd);
    window.addEventListener('pointercancel', handleWindowPointerEnd);
    return () => {
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('pointerup', handleWindowPointerEnd);
      window.removeEventListener('pointercancel', handleWindowPointerEnd);
    };
  }, [draggingPart, finishPointerDrag]);

  const handleAlphaKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 0.1 : 0.05;
    if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      event.preventDefault();
      commitHsva({ ...hsva, a: Math.min(1, Math.round((hsva.a + step) * 100) / 100) });
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      event.preventDefault();
      commitHsva({ ...hsva, a: Math.max(0, Math.round((hsva.a - step) * 100) / 100) });
    } else if (event.key === 'Home') {
      event.preventDefault();
      commitHsva({ ...hsva, a: 0 });
    } else if (event.key === 'End') {
      event.preventDefault();
      commitHsva({ ...hsva, a: 1 });
    }
  };

  const handleHexChange = (raw: string) => {
    const cleaned = raw.replace(/[^#0-9a-fA-F]/g, '').slice(0, 9);
    setHexDraft(cleaned);
    const parsed = parseHexColor(cleaned);
    if (parsed && (cleaned.replace('#', '').length === 6 || cleaned.replace('#', '').length === 8)) {
      const nextHsv = rgbToHsv(parsed.r, parsed.g, parsed.b);
      commitHsva({
        h: nextHsv.s < 1 ? hsva.h : nextHsv.h,
        s: nextHsv.s,
        v: nextHsv.v,
        a: cleaned.replace('#', '').length === 8 && showAlpha ? parsed.a : hsva.a,
      });
    }
  };

  const handleRgbChannelChange = (channel: 'r' | 'g' | 'b', raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, 3);
    const num = digits === '' ? 0 : clampNumber(Number.parseInt(digits, 10), 0, 255);
    const nextRgb = { ...rgb, [channel]: num };
    const nextHsv = rgbToHsv(nextRgb.r, nextRgb.g, nextRgb.b);
    commitHsva({
      h: nextHsv.s < 1 ? hsva.h : nextHsv.h,
      s: nextHsv.s,
      v: nextHsv.v,
      a: hsva.a,
    });
  };

  const supportsEyeDropper =
    typeof window !== 'undefined' &&
    typeof (window as unknown as { EyeDropper?: new () => EyeDropperLike }).EyeDropper ===
      'function';

  const handleEyeDropper = async () => {
    const EyeDropperCtor = (window as unknown as { EyeDropper?: new () => EyeDropperLike })
      .EyeDropper;
    if (!EyeDropperCtor) return;
    try {
      const result = await new EyeDropperCtor().open();
      const parsed = parseHexColor(result.sRGBHex);
      if (parsed) {
        const nextHsv = rgbToHsv(parsed.r, parsed.g, parsed.b);
        commitHsva({ ...nextHsv, a: hsva.a });
      }
    } catch {
      // User cancelled eyedropper
    }
  };

  return (
    <div className={cn('flex w-[252px] flex-col gap-3.5 select-none', className)}>
      <div className="flex items-center justify-between gap-2">
        <span
          className="text-[13.5px] font-semibold tracking-[-0.01em]"
          style={{ color: 'var(--text-primary)' }}
        >
          {title}
        </span>
        <span
          aria-hidden="true"
          className="kl-alpha-checker relative inline-flex size-5 shrink-0 overflow-hidden rounded-full"
          style={{ border: '1px solid var(--border-hairline)' }}
        >
          <span
            className="absolute inset-0 rounded-full"
            style={{ backgroundColor: previewRgbaCss }}
          />
        </span>
      </div>

      {/* Circular Hue Ring + Centered Circular Saturation/Brightness Disc */}
      <div className="flex items-center justify-center py-0.5">
        <div
          className="relative flex items-center justify-center"
          style={{ width: `${WHEEL_SIZE}px`, height: `${WHEEL_SIZE}px` }}
        >
          <div
            ref={wheelRef}
            role="slider"
            tabIndex={0}
            aria-label="Hue"
            aria-valuemin={0}
            aria-valuemax={360}
            aria-valuenow={Math.round(hsva.h)}
            onPointerDown={handleWheelPointerDown}
            onPointerMove={handleWheelPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onLostPointerCapture={endDrag}
            onKeyDown={(event) => {
              if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
                event.preventDefault();
                commitHsva({ ...hsva, h: hsva.h + (event.shiftKey ? 15 : 5) });
              } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
                event.preventDefault();
                commitHsva({ ...hsva, h: hsva.h - (event.shiftKey ? 15 : 5) });
              }
            }}
            className="absolute inset-0 cursor-pointer rounded-full touch-none"
          >
            {/* Rainbow Hue Ring */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 rounded-full"
              style={{
                background:
                  'conic-gradient(from 0deg, #ff0000 0deg, #ffff00 60deg, #00ff00 120deg, #00ffff 180deg, #0000ff 240deg, #ff00ff 300deg, #ff0000 360deg)',
                WebkitMask: `radial-gradient(farthest-side, transparent calc(100% - ${RING_THICKNESS}px), #000 calc(100% - ${RING_THICKNESS - 0.75}px))`,
                mask: `radial-gradient(farthest-side, transparent calc(100% - ${RING_THICKNESS}px), #000 calc(100% - ${RING_THICKNESS - 0.75}px))`,
              }}
            />

            {/* Hue Thumb Handle */}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute left-0 top-0 size-[26px] rounded-full transition-transform duration-150 ease-out"
              style={{
                backgroundColor: pureHueCss,
                border: '2.5px solid #ffffff',
                boxShadow: '0 2px 8px rgba(15, 23, 42, 0.3), 0 0 0 1px rgba(15, 23, 42, 0.08)',
                transform: `translate3d(${hueHandleX - 13}px, ${hueHandleY - 13}px, 0) scale(${draggingPart === 'hue' ? 1.12 : 1})`,
                zIndex: 2,
              }}
            />
          </div>

          {/* Centered Inner Saturation / Brightness Disc (sibling slider to avoid nested-interactive) */}
          <div
            ref={discRef}
            data-testid="color-picker-sv-disc"
            role="slider"
            tabIndex={0}
            aria-label="Saturation and brightness"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(hsva.s)}
            aria-valuetext={`Saturation ${Math.round(hsva.s)}%, brightness ${Math.round(hsva.v)}%`}
            onPointerDown={handleDiscPointerDown}
            onPointerMove={handleDiscPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onLostPointerCapture={endDrag}
            onKeyDown={(event) => {
              const step = event.shiftKey ? 10 : 4;
              if (event.key === 'ArrowRight') {
                event.preventDefault();
                event.stopPropagation();
                commitHsva({ ...hsva, s: clampNumber(hsva.s + step, 0, 100) });
              } else if (event.key === 'ArrowLeft') {
                event.preventDefault();
                event.stopPropagation();
                commitHsva({ ...hsva, s: clampNumber(hsva.s - step, 0, 100) });
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                event.stopPropagation();
                commitHsva({ ...hsva, v: clampNumber(hsva.v + step, 0, 100) });
              } else if (event.key === 'ArrowDown') {
                event.preventDefault();
                event.stopPropagation();
                commitHsva({ ...hsva, v: clampNumber(hsva.v - step, 0, 100) });
              }
            }}
            className="relative z-[1] cursor-crosshair overflow-hidden rounded-full touch-none"
            style={{
              width: `${DISC_SIZE}px`,
              height: `${DISC_SIZE}px`,
              backgroundColor: pureHueCss,
              boxShadow: 'inset 0 0 0 1px rgba(15, 23, 42, 0.1)',
            }}
          >
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0"
              style={{ background: 'linear-gradient(to right, #ffffff, rgba(255, 255, 255, 0))' }}
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0"
              style={{ background: 'linear-gradient(to bottom, rgba(0, 0, 0, 0), #000000)' }}
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute left-0 top-0 size-[14px] rounded-full transition-transform duration-100 ease-out"
              style={{
                backgroundColor: solidRgbCss,
                border: '2px solid #ffffff',
                boxShadow: '0 1px 5px rgba(0, 0, 0, 0.45)',
                transform: `translate3d(${svHandle.x - 7}px, ${svHandle.y - 7}px, 0) scale(${draggingPart === 'sv' ? 1.18 : 1})`,
              }}
            />
          </div>
        </div>
      </div>

      {/* Opacity / Alpha Checkerboard Slider */}
      {showAlpha ? (
        <div
          ref={alphaRef}
          role="slider"
          tabIndex={0}
          aria-label="Opacity"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(hsva.a * 100)}
          onPointerDown={handleAlphaPointerDown}
          onPointerMove={handleAlphaPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
          onKeyDown={handleAlphaKeyDown}
          className="-my-3.5 flex min-h-[44px] w-full cursor-pointer items-center touch-none"
        >
          <div
            className="kl-alpha-checker relative h-3.5 w-full rounded-full"
            style={{ border: '1px solid var(--border-hairline)' }}
          >
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 rounded-full"
              style={{
                background: `linear-gradient(to right, rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0), rgb(${rgb.r}, ${rgb.g}, ${rgb.b}))`,
              }}
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 size-[18px] -translate-x-1/2 -translate-y-1/2 rounded-full transition-transform duration-150 ease-out"
              style={{
                left: `${hsva.a * 100}%`,
                backgroundColor: previewRgbaCss,
                border: '2.5px solid #ffffff',
                boxShadow: '0 1px 5px rgba(15, 23, 42, 0.35), 0 0 0 1px rgba(15, 23, 42, 0.08)',
                transform: `translate(-50%, -50%) scale(${draggingPart === 'alpha' ? 1.14 : 1})`,
              }}
            />
          </div>
        </div>
      ) : null}

      {/* HEX + R / G / B Inputs + Optional Eyedropper */}
      <div className="flex flex-wrap items-start gap-2 min-[960px]:flex-nowrap min-[960px]:gap-1.5">
        <label className="flex w-full min-w-0 flex-col items-center gap-1 min-[960px]:w-auto min-[960px]:flex-[2.1]">
          <input
            type="text"
            aria-label="Hex color"
            value={hexDraft}
            onChange={(event) => handleHexChange(event.target.value)}
            onBlur={() => setHexDraft(rgbaToHex({ ...rgb, a: 1 }, { includeAlpha: false }))}
            spellCheck={false}
            className="min-h-[44px] w-full min-w-[96px] rounded-[7px] border border-transparent px-2 text-center font-mono text-[16px] font-medium tabular-nums transition-colors duration-150 focus:border-[var(--accent)] min-[960px]:min-h-[36px] min-[960px]:min-w-0 min-[960px]:px-1.5 min-[960px]:text-[12px]"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              color: 'var(--text-primary)',
            }}
          />
          <span
            className="text-[11px] font-medium leading-none"
            style={{ color: 'var(--text-secondary)' }}
          >
            #
          </span>
        </label>

        <div className="flex w-full min-w-0 items-start gap-1.5 min-[960px]:contents">
          {(
            [
              ['r', 'Red', rgb.r, 'R'],
              ['g', 'Green', rgb.g, 'G'],
              ['b', 'Blue', rgb.b, 'B'],
            ] as const
          ).map(([channel, ariaLabel, channelValue, shortLabel]) => (
            <label key={channel} className="flex min-w-0 flex-1 flex-col items-center gap-1">
              <input
                type="text"
                inputMode="numeric"
                aria-label={ariaLabel}
                value={String(channelValue)}
                onChange={(event) => handleRgbChannelChange(channel, event.target.value)}
                className="min-h-[44px] min-w-[44px] w-full rounded-[7px] border border-transparent px-1.5 text-center font-mono text-[16px] font-medium tabular-nums transition-colors duration-150 focus:border-[var(--accent)] min-[960px]:min-h-[36px] min-[960px]:min-w-0 min-[960px]:px-1 min-[960px]:text-[12px]"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  color: 'var(--text-primary)',
                }}
              />
              <span
                className="text-[11px] font-medium leading-none"
                style={{ color: 'var(--text-secondary)' }}
              >
                {shortLabel}
              </span>
            </label>
          ))}

          {supportsEyeDropper ? (
            <Tooltip content="Pick color from screen" placement="top">
              <button
                type="button"
                aria-label="Pick color from screen"
                onClick={() => void handleEyeDropper()}
                className="inline-flex size-11 min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-lg bg-transparent transition-transform duration-150 hover:scale-105 active:scale-95 min-[960px]:-my-1.5"
                style={{ color: 'var(--text-secondary)' }}
              >
                <span
                  className="inline-flex size-8 items-center justify-center rounded-[7px] transition-colors duration-150 hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                >
                  <Icon name="pipette" size={15} />
                </span>
              </button>
            </Tooltip>
          ) : null}
        </div>
      </div>
    </div>
  );
}
