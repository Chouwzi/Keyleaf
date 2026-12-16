import { useCallback, useState, type ReactNode } from 'react';
import { RecorderPill, type RecorderPillProps } from './RecorderPill';

const STORAGE_KEY = 'kl-studio-rail-open';

function readOpen(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

/**
 * Shared state for the studio panel (the recording form).
 * true  = form open (pill collapsed away, its toggle lives inside the form)
 * false = form closed, expanded pill floats over the chat/editor
 */
export function useStudioRailOpen(): readonly [boolean, (next: boolean) => void] {
  const [open, setOpenState] = useState<boolean>(readOpen);
  const setOpen = useCallback((next: boolean) => {
    setOpenState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next ? '1' : '0');
    } catch {
      /* storage unavailable */
    }
  }, []);
  return [open, setOpen] as const;
}

export type StudioRailDockProps = Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pill: Omit<RecorderPillProps, 'open' | 'onOpenChange' | 'orientation' | 'defaultOpen'>;
  /** The full studio panel (status, mic/meeting, outline, Ask AI). */
  children: ReactNode;
}>;

/**
 * Right-edge dock. The pill is the collapsed form of the studio panel:
 * - form open   -> no pill; a collapse button inside the form header closes it
 * - form closed -> the expanded pill floats above the chat/editor (higher
 *   z-index, takes no layout space); its X button reopens the form
 */
export function StudioRailDock({ open, onOpenChange, pill, children }: StudioRailDockProps) {
  return (
    <div className="kl-rail-dock flex h-full shrink-0" data-open={open ? 'true' : 'false'}>
      <div
        className="kl-rail-panel"
        data-open={open ? 'true' : 'false'}
        aria-hidden={!open}
        inert={!open}
      >
        <div className="kl-rail-panel-inner">{children}</div>
      </div>
      {open ? null : (
        <div className="kl-rail-pillcol" data-floating="true">
          <RecorderPill
            {...pill}
            orientation="vertical"
            open
            onOpenChange={(pillOpen) => onOpenChange(!pillOpen)}
          />
        </div>
      )}
    </div>
  );
}
