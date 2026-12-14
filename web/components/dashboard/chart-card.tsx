"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { UnauthorizedError, analyticsQuery, type AnalyticsParams } from "@/lib/analytics-api";
import {
  DEFAULT_PERIOD,
  periodLabel,
  periodOptions,
  periodRange,
  type DayRange,
  type PeriodId,
} from "@/lib/dashboard/periods";

// Общее для всех графиков дашборда: с какого дня есть данные (для «всего
// времени» и списков периодов), счётчик «Обновить» и что делать, если сессия
// истекла.
export interface DashboardContextValue {
  since: string;
  refreshKey: number;
  onUnauthorized: () => void;
}

export const DashboardContext = createContext<DashboardContextValue>({
  since: new Date().toISOString().slice(0, 10),
  refreshKey: 0,
  onUnauthorized: () => {},
});

export const useDashboard = () => useContext(DashboardContext);

export interface QueryState<T> {
  data: T | undefined;
  loading: boolean;
  error: string | undefined;
}

// Данные одного графика. Запросы всех графиков, отрисованных за один проход,
// сами собираются в один пакет (analyticsQuery).
export function useAnalytics<T>(name: string, params: AnalyticsParams = {}): QueryState<T> {
  const { refreshKey, onUnauthorized } = useDashboard();
  const [state, setState] = useState<QueryState<T>>({ data: undefined, loading: true, error: undefined });
  const key = JSON.stringify(params);

  useEffect(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true, error: undefined }));
    analyticsQuery<T>(name, JSON.parse(key))
      .then((data) => alive && setState({ data, loading: false, error: undefined }))
      .catch((e) => {
        if (!alive) return;
        if (e instanceof UnauthorizedError) onUnauthorized();
        setState((s) => ({ ...s, loading: false, error: e instanceof Error ? e.message : "Ошибка" }));
      });
    return () => {
      alive = false;
    };
  }, [name, key, refreshKey, onUnauthorized]);

  return state;
}

// Период графика и его данные: по умолчанию последние 30 дней.
export function usePeriodQuery<T>(name: string, extra: AnalyticsParams = {}, initialPeriod: PeriodId = DEFAULT_PERIOD) {
  const { since } = useDashboard();
  const [period, setPeriod] = useState<PeriodId>(initialPeriod);
  const range = periodRange(period, since);
  const query = useAnalytics<T>(name, { ...range, ...extra });
  return { period, setPeriod, range, label: periodLabel(period, since), ...query };
}

export function PeriodSelect({ value, onChange }: { value: PeriodId; onChange: (value: PeriodId) => void }) {
  const { since } = useDashboard();
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      aria-label="Период"
      className="h-8 max-w-[13rem] rounded-md border border-input bg-transparent px-2 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      {periodOptions(since).map((group) => (
        <optgroup key={group.label} label={group.label}>
          {group.options.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

// Рамка графика: заголовок, пояснение, выбор периода и прочие элементы
// управления справа, состояние загрузки.
export function ChartCard({
  title,
  hint,
  period,
  onPeriod,
  controls,
  wide = false,
  loading = false,
  error,
  children,
}: {
  title: ReactNode;
  hint?: ReactNode;
  period?: PeriodId;
  onPeriod?: (value: PeriodId) => void;
  controls?: ReactNode;
  // На всю ширину сетки: по дням точек много, в половине им тесно.
  wide?: boolean;
  loading?: boolean;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className={`min-w-0 rounded-lg border border-border/60 bg-background/60 p-4 ${wide ? "lg:col-span-2" : ""}`}>
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-medium text-foreground/70">{title}</h2>
          {hint && <p className="mt-1 text-xs text-foreground/50">{hint}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {controls}
          {period !== undefined && onPeriod && <PeriodSelect value={period} onChange={onPeriod} />}
        </div>
      </div>
      <div className={`relative transition-opacity ${loading ? "opacity-50" : ""}`}>
        {error ? <p className="py-24 text-center text-sm text-destructive">{error}</p> : children}
      </div>
    </div>
  );
}

// Сообщение вместо графика, когда показывать нечего.
export function EmptyChart({ children, height = 280 }: { children: ReactNode; height?: number }) {
  return (
    <div className="flex items-center justify-center text-center text-sm text-foreground/40" style={{ height }}>
      {children}
    </div>
  );
}

export type { DayRange };
