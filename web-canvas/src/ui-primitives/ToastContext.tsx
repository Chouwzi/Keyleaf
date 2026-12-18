import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

export type ToastKind = 'info' | 'success' | 'warning' | 'error';
export type ToastIcon = 'recording' | 'check' | 'copy' | 'export' | 'warning' | 'error' | 'info';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastInput {
  id?: string;
  kind: ToastKind;
  icon?: ToastIcon;
  title: string;
  description?: string;
  action?: ToastAction;
  durationMs?: number;
  livePulse?: boolean;
}

export interface ToastItem extends ToastInput {
  id: string;
  createdAt: number;
}

export interface ToastContextValue {
  toasts: readonly ToastItem[];
  pushToast: (input: ToastInput) => string;
  dismissToast: (id: string) => void;
  clearToasts: () => void;
}

export interface ToastProviderProps {
  children: ReactNode;
  maxVisible?: number;
}

interface ToastTimerControl {
  pauseToast: (id: string) => void;
  resumeToast: (id: string) => void;
}

interface TimerRecord {
  timer: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAt: number;
}

const DEFAULT_MAX_VISIBLE = 3;
const DEFAULT_DURATION_BY_KIND: Record<ToastKind, number> = {
  info: 3500,
  success: 3500,
  warning: 6000,
  error: 6000,
};

const NOOP_CONTEXT: ToastContextValue = {
  toasts: [],
  pushToast: (input) => input.id ?? 'toast-noop',
  dismissToast: () => {},
  clearToasts: () => {},
};

const NOOP_TIMER_CONTROL: ToastTimerControl = {
  pauseToast: () => {},
  resumeToast: () => {},
};

const ToastContext = createContext<ToastContextValue>(NOOP_CONTEXT);
const ToastTimerControlContext = createContext<ToastTimerControl>(NOOP_TIMER_CONTROL);

export function ToastProvider({
  children,
  maxVisible = DEFAULT_MAX_VISIBLE,
}: ToastProviderProps) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const seqRef = useRef(0);
  const timersRef = useRef<Map<string, TimerRecord>>(new Map());

  const clearTimerFor = useCallback((id: string) => {
    const existing = timersRef.current.get(id);
    if (existing?.timer) {
      clearTimeout(existing.timer);
    }
    timersRef.current.delete(id);
  }, []);

  const dismissToast = useCallback(
    (id: string) => {
      clearTimerFor(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    },
    [clearTimerFor],
  );

  const scheduleDismiss = useCallback(
    (id: string, delayMs: number) => {
      clearTimerFor(id);
      if (!Number.isFinite(delayMs) || delayMs <= 0) return;
      const timer = setTimeout(() => {
        timersRef.current.delete(id);
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, delayMs);
      timersRef.current.set(id, {
        timer,
        remainingMs: delayMs,
        startedAt: Date.now(),
      });
    },
    [clearTimerFor],
  );

  const pushToast = useCallback(
    (input: ToastInput): string => {
      seqRef.current += 1;
      const id = input.id ?? `kl-toast-${seqRef.current}`;
      const durationMs =
        input.durationMs !== undefined
          ? input.durationMs
          : DEFAULT_DURATION_BY_KIND[input.kind];

      const nextItem: ToastItem = {
        ...input,
        id,
        durationMs,
        createdAt: Date.now(),
      };

      setToasts((prev) => {
        const withoutSame = prev.filter((item) => item.id !== id);
        const combined = [...withoutSame, nextItem];
        if (combined.length > maxVisible) {
          const evicted = combined.slice(0, combined.length - maxVisible);
          for (const old of evicted) {
            clearTimerFor(old.id);
          }
          return combined.slice(-maxVisible);
        }
        return combined;
      });

      scheduleDismiss(id, durationMs);
      return id;
    },
    [clearTimerFor, maxVisible, scheduleDismiss],
  );

  const clearToasts = useCallback(() => {
    for (const record of timersRef.current.values()) {
      if (record.timer) clearTimeout(record.timer);
    }
    timersRef.current.clear();
    setToasts([]);
  }, []);

  const pauseToast = useCallback((id: string) => {
    const record = timersRef.current.get(id);
    if (!record || !record.timer) return;
    clearTimeout(record.timer);
    const elapsed = Math.max(0, Date.now() - record.startedAt);
    record.remainingMs = Math.max(250, record.remainingMs - elapsed);
    record.timer = null;
  }, []);

  const resumeToast = useCallback(
    (id: string) => {
      const record = timersRef.current.get(id);
      if (!record || record.timer !== null) return;
      if (!Number.isFinite(record.remainingMs) || record.remainingMs <= 0) return;
      record.startedAt = Date.now();
      record.timer = setTimeout(() => {
        timersRef.current.delete(id);
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, record.remainingMs);
    },
    [],
  );

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const record of timers.values()) {
        if (record.timer) clearTimeout(record.timer);
      }
      timers.clear();
    };
  }, []);

  const value = useMemo<ToastContextValue>(
    () => ({ toasts, pushToast, dismissToast, clearToasts }),
    [toasts, pushToast, dismissToast, clearToasts],
  );

  const timerControl = useMemo<ToastTimerControl>(
    () => ({ pauseToast, resumeToast }),
    [pauseToast, resumeToast],
  );

  return (
    <ToastTimerControlContext.Provider value={timerControl}>
      <ToastContext.Provider value={value}>{children}</ToastContext.Provider>
    </ToastTimerControlContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  return useContext(ToastContext);
}

export function useHasToastProvider(): boolean {
  return useContext(ToastContext) !== NOOP_CONTEXT;
}

export function useToastTimerControl(): ToastTimerControl {
  return useContext(ToastTimerControlContext);
}
