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

export interface ToastInput {
  id?: string;
  kind: ToastKind;
  title: string;
  description?: string;
  durationMs?: number;
}

export interface ToastItem extends ToastInput {
  id: string;
  createdAt: number;
}

export interface ToastContextValue {
  toasts: readonly ToastItem[];
  pushToast: (input: ToastInput) => string;
  dismissToast: (id: string) => void;
}

const DEFAULT_DURATION: Record<ToastKind, number> = {
  info: 3500,
  success: 3500,
  warning: 5500,
  error: 6000,
};

const ToastContext = createContext<ToastContextValue>({
  toasts: [],
  pushToast: (input) => input.id ?? 'noop',
  dismissToast: () => {},
});

export function ToastProvider({ children }: Readonly<{ children: ReactNode }>) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const seqRef = useRef(0);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const dismissToast = useCallback((id: string) => {
    const timer = timersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback(
    (input: ToastInput): string => {
      seqRef.current += 1;
      const id = input.id ?? `admin-toast-${seqRef.current}`;
      const durationMs = input.durationMs ?? DEFAULT_DURATION[input.kind];
      const existingTimer = timersRef.current.get(id);
      if (existingTimer) clearTimeout(existingTimer);

      const item: ToastItem = { ...input, id, createdAt: Date.now(), durationMs };
      setToasts((prev) => [...prev.filter((t) => t.id !== id), item].slice(-4));

      if (durationMs > 0) {
        const timer = setTimeout(() => {
          timersRef.current.delete(id);
          setToasts((prev) => prev.filter((t) => t.id !== id));
        }, durationMs);
        timersRef.current.set(id, timer);
      }
      return id;
    },
    [],
  );

  useEffect(() => {
    const map = timersRef.current;
    return () => {
      for (const timer of map.values()) clearTimeout(timer);
      map.clear();
    };
  }, []);

  const value = useMemo(
    () => ({ toasts, pushToast, dismissToast }),
    [toasts, pushToast, dismissToast],
  );

  return <ToastContext.Provider value={value}>{children}</ToastContext.Provider>;
}

export function useToast(): ToastContextValue {
  return useContext(ToastContext);
}
