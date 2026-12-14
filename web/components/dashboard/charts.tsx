"use client";

import { useState } from "react";
import type {
  ActiveDailyPoint,
  ActivePeriodPoint,
  BlockedPoint,
  ErrorDatum,
  ErrorPlatformPoint,
  ErrorTimeseriesPoint,
  OverviewData,
  PlatformDatum,
  SourceDatum,
  TimeseriesPoint,
  TrafficPoint,
  WeekdayPoint,
} from "@/lib/analytics-api";
import { rangeDayKeys, rangeEdges, weekdayOccurrences, type DayRange } from "@/lib/dashboard/periods";
import { ChartCard, EmptyChart, usePeriodQuery } from "./chart-card";
import { EChart, categoryOption, pieOption } from "./echart";
import {
  ERROR_COLORS,
  PLATFORM_COLORS,
  PLATFORM_OPTIONS,
  SOURCE_COLORS,
  SOURCE_LABELS,
  formatBytes,
  formatDay,
  formatLongDate,
  formatMonth,
  formatWeek,
  pickByteUnit,
} from "./format";

// Графики дашборда. Каждый сам выбирает период (по умолчанию последние 30
// дней) и сам загружает данные; длинные графики листаются по горизонтали.

// Ширина одной точки: линиям хватает меньше, чем столбикам.
const LINE_POINT = 14;
const BAR_POINT = 16;

const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

export function StatCard({ label, value, hint }: { label: string; value: string | number; hint?: string }) {
  return (
    <div className="rounded-lg border border-border/60 bg-background/60 p-4">
      <div className="text-sm text-foreground/60">{label}</div>
      <div className="mt-1 text-2xl font-semibold">{value}</div>
      {hint && <div className="mt-1 text-xs text-foreground/40">{hint}</div>}
    </div>
  );
}

// Даты периода для подписи: «14 октября 2026 — 12 ноября 2026 (сегодня — по
// текущий момент, дни по UTC)». «г.», которое ru-RU ставит после года,
// срезаем: за ним в подписи идёт своя точка.
function rangeText(range: DayRange): string {
  const { first, last, current } = rangeEdges(range);
  const date = (day: string) => formatLongDate(`${day}T00:00:00Z`).replace(/\s*г\.$/, "");
  const suffix = current ? " (сегодня — по текущий момент, дни по UTC)" : "";
  return first === last ? `${date(first)}${suffix}` : `${date(first)} — ${date(last)}${suffix}`;
}

// «1 попытка», «3 попытки», «5 попыток».
function attemptsWord(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return "попытка";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "попытки";
  return "попыток";
}

// Счётчики скачиваний за выбранный период: бот, сайт и расширение, без
// запросов напрямую в API (это проверки при разработке).
export function DownloadStatCards() {
  const q = usePeriodQuery<OverviewData>("overview");
  const o = q.data;
  const value = (n: number | undefined) => (n === undefined ? "…" : n);
  return (
    <ChartCard
      title={`Скачивания — ${lower(q.label)}`}
      hint={`${rangeText(q.range)}. Бот, сайт и расширение; успешные — включая файлы, уже удалённые с диска`}
      period={q.period}
      onPeriod={q.setPeriod}
      loading={q.loading}
      error={q.error}
    >
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
        <StatCard label="Попыток" value={value(o?.totalDownloads)} />
        <StatCard label="Успешных" value={value(o?.completedDownloads)} />
        <StatCard label="Ошибок" value={value(o?.failedDownloads)} />
        <StatCard
          label="Успешность"
          value={o ? (o.successRate !== null ? `${Math.round(o.successRate * 100)}%` : "—") : "…"}
          hint="Успешные из завершённых"
        />
        <StatCard
          label="Отказов площадки"
          value={value(o?.linkFailures)}
          hint="Ссылку не удалось разобрать — до скачивания не дошло (с 09.11.2026)"
        />
      </div>
      {/* Сайт мог обновиться раньше сервера — тогда этих полей ещё нет. */}
      {o?.allTimeTotal !== undefined && o.allTimeCompleted !== undefined && (
        <p className="mt-3 text-sm text-foreground/60">
          За всё время: <span className="font-medium text-foreground">{o.allTimeTotal}</span>{" "}
          {attemptsWord(o.allTimeTotal)}, из них успешных —{" "}
          <span className="font-medium text-foreground">{o.allTimeCompleted}</span>
        </p>
      )}
    </ChartCard>
  );
}

export function DownloadsUsersChart({ wide = false }: { wide?: boolean }) {
  const q = usePeriodQuery<TimeseriesPoint[]>("timeseries");
  const data = (q.data ?? []).map((p) => ({ ...p, label: formatDay(p.day) }));
  return (
    <ChartCard
      title={`Скачивания и новые пользователи — ${lower(q.label)}`}
      hint="Попытки скачивания (бот, сайт и расширение) и впервые пришедшие в бот или на сайт за день (UTC)"
      period={q.period}
      onPeriod={q.setPeriod}
      loading={q.loading}
      error={q.error}
      wide={wide}
    >
      <EChart
        points={data.length}
        pointWidth={LINE_POINT}
        option={categoryOption({
          data,
          type: "line",
          series: [
            { key: "downloads", name: "Скачивания", color: "#ef4444" },
            { key: "newUsers", name: "Новые пользователи", color: "#3b82f6" },
          ],
        })}
      />
    </ChartCard>
  );
}

const WEEKDAYS = ["Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье"];
const WEEKDAYS_SHORT = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const WEEKDAY_SOURCES = ["BOT", "WEB", "EXTENSION"] as const;

// В какие дни недели качают больше: успешные скачивания за период по дням
// недели, стопкой по источникам. В подсказке — среднее за один такой день:
// в месяце понедельников бывает и четыре, и пять, и сумма это скрывает.
export function WeekdayChart() {
  const q = usePeriodQuery<WeekdayPoint[]>("weekdays");
  const occurrences = weekdayOccurrences(q.range);
  const data = WEEKDAYS.map((name, i) => {
    const point: Record<string, string | number> = { label: WEEKDAYS_SHORT[i], name, total: 0, average: 0 };
    for (const source of WEEKDAY_SOURCES) point[source] = 0;
    for (const row of q.data ?? []) {
      if (row.weekday !== i + 1) continue;
      point[row.source] = row.count;
      point.total = Number(point.total) + row.count;
    }
    point.average = occurrences[i] ? Number(point.total) / occurrences[i] : 0;
    return point;
  });
  const best = data.reduce((a, b) => (Number(b.average) > Number(a.average) ? b : a), data[0]);
  const hasData = data.some((d) => Number(d.total) > 0);
  const round = (n: number) => n.toLocaleString("ru-RU", { maximumFractionDigits: 1 });

  return (
    <ChartCard
      title={`Скачивания по дням недели — ${lower(q.label)}`}
      hint={
        hasData
          ? `Успешные скачивания (UTC). Больше всего в среднем — ${String(best.name).toLowerCase()}: ${round(Number(best.average))} в день`
          : "Успешные скачивания (UTC)"
      }
      period={q.period}
      onPeriod={q.setPeriod}
      loading={q.loading}
      error={q.error}
    >
      {hasData ? (
        <EChart
          option={(() => {
            const option = categoryOption({
              data,
              type: "bar",
              stack: true,
              series: WEEKDAY_SOURCES.map((source) => ({ key: source, name: SOURCE_LABELS[source], color: SOURCE_COLORS[source] })),
            }) as Record<string, unknown>;
            // В заголовке подсказки — день целиком и среднее за один такой день.
            option.tooltip = {
              trigger: "axis",
              formatter: (items: { dataIndex: number; marker: string; seriesName: string; value: number }[]) => {
                const p = data[items[0]?.dataIndex ?? 0];
                const head = `${p.name}: ${p.total}, в среднем ${round(Number(p.average))} в день`;
                return [head, ...items.map((i) => `${i.marker}${i.seriesName}: ${i.value}`)].join("<br/>");
              },
            };
            return option;
          })()}
        />
      ) : (
        <EmptyChart>{q.loading ? "Загрузка…" : "За период нет успешных скачиваний"}</EmptyChart>
      )}
    </ChartCard>
  );
}

// Число успешных скачиваний по дням — отдельной линией на каждую площадку.
export function PlatformCountsChart() {
  const q = usePeriodQuery<TrafficPoint[]>("traffic/daily");
  const rows = q.data ?? [];
  const platforms = Array.from(new Set(rows.map((r) => r.platform))).sort();
  const byDay = new Map<string, Record<string, number>>();
  for (const row of rows) byDay.set(row.period, { ...(byDay.get(row.period) ?? {}), [row.platform]: row.count });
  const data = rangeDayKeys(q.range).map((key) => {
    const counts = byDay.get(key) ?? {};
    const point: Record<string, string | number> = { label: formatDay(key) };
    for (const platform of platforms) point[platform] = counts[platform] ?? 0;
    return point;
  });

  return (
    <ChartCard
      title={`Успешные скачивания по платформам — ${lower(q.label)}`}
      period={q.period}
      onPeriod={q.setPeriod}
      loading={q.loading}
      error={q.error}
    >
      <EChart
        points={data.length}
        pointWidth={LINE_POINT}
        option={categoryOption({
          data,
          type: "line",
          series: platforms.map((p) => ({ key: p, name: p, color: PLATFORM_COLORS[p] ?? "#9ca3af" })),
        })}
      />
    </ChartCard>
  );
}

export function PlatformsPie() {
  const q = usePeriodQuery<PlatformDatum[]>("platforms");
  const data = q.data ?? [];
  return (
    <ChartCard
      title={`Платформы — ${lower(q.label)}`}
      hint="Все попытки скачивания, включая неудачные"
      period={q.period}
      onPeriod={q.setPeriod}
      loading={q.loading}
      error={q.error}
    >
      {data.length ? (
        <EChart
          option={pieOption(data.map((p) => ({ name: p.platform, value: p.count, color: PLATFORM_COLORS[p.platform] ?? "#9ca3af" })))}
        />
      ) : (
        <EmptyChart>{q.loading ? "Загрузка…" : "За период нет скачиваний"}</EmptyChart>
      )}
    </ChartCard>
  );
}

export function SourcesPie() {
  const q = usePeriodQuery<SourceDatum[]>("sources");
  const data = q.data ?? [];
  return (
    <ChartCard
      title={`Бот, сайт и расширение — ${lower(q.label)}`}
      hint="Все попытки скачивания по источникам"
      period={q.period}
      onPeriod={q.setPeriod}
      loading={q.loading}
      error={q.error}
    >
      {data.length ? (
        <EChart
          option={pieOption(
            data.map((s) => ({ name: SOURCE_LABELS[s.source] ?? s.source, value: s.count, color: SOURCE_COLORS[s.source] ?? "#9ca3af" })),
          )}
        />
      ) : (
        <EmptyChart>{q.loading ? "Загрузка…" : "За период нет скачиваний"}</EmptyChart>
      )}
    </ChartCard>
  );
}

function PlatformSelect({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      aria-label="Платформа"
      className="h-8 rounded-md border border-input bg-transparent px-2 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      {PLATFORM_OPTIONS.map((option) => (
        <option key={option} value={option}>
          {option}
        </option>
      ))}
    </select>
  );
}

// Объём скачанного одной площадкой по дням или месяцам: из сети и из кеша,
// стопкой. Площадка выбирается у каждого графика своя, по умолчанию YouTube —
// его трафик идёт через прокси с оплатой за гигабайты.
export function TrafficChart({ unit }: { unit: "day" | "month" }) {
  const q = usePeriodQuery<TrafficPoint[]>(unit === "day" ? "traffic/daily" : "traffic/monthly");
  const [platform, setPlatform] = useState("YOUTUBE");

  const byKey = new Map<string, { bytes: number; cachedBytes: number }>();
  for (const row of q.data ?? []) {
    if (row.platform === platform) byKey.set(row.period, { bytes: row.bytes, cachedBytes: row.cachedBytes });
  }
  const keys = unit === "day" ? rangeDayKeys(q.range) : Array.from(byKey.keys()).sort();
  const format = unit === "day" ? formatDay : formatMonth;
  const max = Math.max(0, ...keys.map((k) => (byKey.get(k)?.bytes ?? 0) + (byKey.get(k)?.cachedBytes ?? 0)));
  const byteUnit = pickByteUnit(max);
  const data = keys.map((key) => ({
    label: format(key),
    bytes: (byKey.get(key)?.bytes ?? 0) / byteUnit.size,
    cachedBytes: (byKey.get(key)?.cachedBytes ?? 0) / byteUnit.size,
  }));
  const total = keys.reduce((sum, k) => sum + (byKey.get(k)?.bytes ?? 0), 0);
  const cached = keys.reduce((sum, k) => sum + (byKey.get(k)?.cachedBytes ?? 0), 0);
  const round = (v: number) => v.toLocaleString("ru-RU", { maximumFractionDigits: 2 });

  return (
    <ChartCard
      title={`Объём скачанного по ${unit === "day" ? "дням" : "месяцам"} — ${lower(q.label)}`}
      hint={`Из сети ${formatBytes(total)}, из кеша ${formatBytes(cached)}`}
      period={q.period}
      onPeriod={q.setPeriod}
      controls={<PlatformSelect value={platform} onChange={setPlatform} />}
      loading={q.loading}
      error={q.error}
    >
      <EChart
        points={data.length}
        pointWidth={unit === "day" ? BAR_POINT : 60}
        option={categoryOption({
          data,
          type: "bar",
          stack: true,
          yUnit: byteUnit.label,
          valueFormatter: (value) => `${round(Number(value))} ${byteUnit.label}`,
          series: [
            { key: "bytes", name: "Из сети", color: PLATFORM_COLORS[platform] ?? "#9ca3af" },
            { key: "cachedBytes", name: "Из кеша (без трафика)", color: "rgba(156, 163, 175, 0.5)" },
          ],
        })}
      />
    </ChartCard>
  );
}

// Сколько скачано из сети каждой площадкой за период.
export function VolumePie() {
  const q = usePeriodQuery<TrafficPoint[]>("traffic/daily");
  const totals = new Map<string, number>();
  for (const row of q.data ?? []) totals.set(row.platform, (totals.get(row.platform) ?? 0) + row.bytes);
  const volume = Array.from(totals.entries())
    .filter(([, bytes]) => bytes > 0)
    .map(([platform, bytes]) => ({ platform, bytes }))
    .sort((a, b) => b.bytes - a.bytes);

  return (
    <ChartCard
      title={`Объём по платформам — ${lower(q.label)}`}
      period={q.period}
      onPeriod={q.setPeriod}
      loading={q.loading}
      error={q.error}
    >
      {volume.length ? (
        <EChart
          option={pieOption(
            volume.map((v) => ({ name: v.platform, value: v.bytes, color: PLATFORM_COLORS[v.platform] ?? "#9ca3af" })),
            formatBytes,
          )}
        />
      ) : (
        <EmptyChart>{q.loading ? "Загрузка…" : "За период нет данных о размере файлов"}</EmptyChart>
      )}
    </ChartCard>
  );
}

const ACTIVE_METRICS = {
  dau: { label: "DAU", hint: "Активных за календарный день (UTC); сегодняшний ещё растёт" },
  wau: { label: "WAU", hint: "Активных за 7 дней на каждую дату" },
  mau: { label: "MAU", hint: "Активных за 30 дней на каждую дату" },
} as const;

export function ActiveDailyChart({ metric, wide = false }: { metric: keyof typeof ACTIVE_METRICS; wide?: boolean }) {
  const q = usePeriodQuery<ActiveDailyPoint[]>("users/active/daily");
  const data = (q.data ?? []).map((p) => ({ ...p, label: formatDay(p.day) }));
  const { label, hint } = ACTIVE_METRICS[metric];
  return (
    <ChartCard
      title={`${label} по дням — ${lower(q.label)}`}
      hint={hint}
      period={q.period}
      onPeriod={q.setPeriod}
      loading={q.loading}
      error={q.error}
      wide={wide}
    >
      <EChart
        points={data.length}
        pointWidth={LINE_POINT}
        option={categoryOption({ data, type: "line", series: [{ key: metric, name: label, color: "#3b82f6" }] })}
      />
    </ChartCard>
  );
}

// Активные пользователи по календарным неделям или месяцам, которые
// пересекаются с периодом; крайние считаются целиком.
export function ActivePeriodChart({ unit }: { unit: "week" | "month" }) {
  const q = usePeriodQuery<ActivePeriodPoint[]>(unit === "week" ? "users/active/weekly" : "users/active/monthly");
  const format = unit === "week" ? formatWeek : formatMonth;
  const data = (q.data ?? []).map((p) => ({ label: format(p.period), users: p.users }));
  return (
    <ChartCard
      title={`Активные пользователи по ${unit === "week" ? "неделям" : "месяцам"} — ${lower(q.label)}`}
      hint={
        unit === "week"
          ? "Разных пользователей за неделю с понедельника (подпись — её понедельник); текущая ещё растёт"
          : "Разных пользователей за календарный месяц; текущий ещё растёт"
      }
      period={q.period}
      onPeriod={q.setPeriod}
      loading={q.loading}
      error={q.error}
    >
      <EChart
        points={data.length}
        pointWidth={unit === "week" ? 44 : 60}
        option={categoryOption({ data, type: "bar", rounded: true, series: [{ key: "users", name: "Активных", color: "#3b82f6" }] })}
      />
    </ChartCard>
  );
}

const BLOCKED_UNITS = {
  day: { query: "users/blocked/daily", title: "по дням", format: formatDay, width: BAR_POINT },
  week: { query: "users/blocked/weekly", title: "по неделям", format: formatWeek, width: 60 },
  month: { query: "users/blocked/monthly", title: "по месяцам", format: formatMonth, width: 72 },
} as const;

// Приток и отток: новые пользователи, блокировки и разблокировки бота — три
// серии в одних единицах (люди), поэтому одна ось.
export function BlockedChart({ unit, wide = false }: { unit: keyof typeof BLOCKED_UNITS; wide?: boolean }) {
  const config = BLOCKED_UNITS[unit];
  const q = usePeriodQuery<BlockedPoint[]>(config.query);
  const data = (q.data ?? []).map((p) => ({ ...p, label: config.format(p.period) }));
  return (
    <ChartCard
      title={`Новые пользователи и блокировки ${config.title} — ${lower(q.label)}`}
      hint="Сколько человек впервые пришли в бот или на сайт, заблокировали и разблокировали бота (UTC); блокировки — с 29.10.2026"
      period={q.period}
      onPeriod={q.setPeriod}
      loading={q.loading}
      error={q.error}
      wide={wide}
    >
      <EChart
        points={data.length}
        pointWidth={config.width}
        option={categoryOption({
          data,
          type: "bar",
          rounded: true,
          series: [
            { key: "newUsers", name: "Новые пользователи", color: "#3b82f6" },
            { key: "blocked", name: "Заблокировали", color: "#ef4444" },
            { key: "unblocked", name: "Разблокировали", color: "#22c55e" },
          ],
        })}
      />
    </ChartCard>
  );
}

export function ErrorsByCategoryChart() {
  const q = usePeriodQuery<ErrorDatum[]>("errors");
  const data = q.data ?? [];
  return (
    <ChartCard
      title={`Ошибки по категориям — ${lower(q.label)}`}
      hint="Упавшие скачивания и, с 09.11.2026, отказы площадки ещё при разборе ссылки"
      period={q.period}
      onPeriod={q.setPeriod}
      loading={q.loading}
      error={q.error}
    >
      {data.length ? (
        <EChart
          option={{
            tooltip: { trigger: "axis" },
            xAxis: { type: "category", data: data.map((e) => e.category), axisLabel: { interval: 0, rotate: 20, fontSize: 11, hideOverlap: false } },
            yAxis: { type: "value", minInterval: 1 },
            series: [
              {
                type: "bar",
                name: "Ошибок",
                data: data.map((e) => ({ value: e.count, itemStyle: { color: ERROR_COLORS[e.category] ?? "#9ca3af" } })),
              },
            ],
          }}
        />
      ) : (
        <EmptyChart>{q.loading ? "Загрузка…" : "За период ошибок нет"}</EmptyChart>
      )}
    </ChartCard>
  );
}

// Ошибки по дням стопкой по площадкам: всплеск у одной площадки — почти
// всегда её блокировка или поломка (так 08.11.2026 Instagram перестал
// пускать сервер без входа).
export function ErrorsByPlatformChart() {
  const q = usePeriodQuery<ErrorPlatformPoint[]>("errors/platforms");
  const rows = q.data ?? [];
  const platforms = Array.from(new Set(rows.map((r) => r.platform))).sort();
  const byDay = new Map<string, Record<string, number>>();
  for (const row of rows) {
    byDay.set(row.day, { ...(byDay.get(row.day) ?? {}), [row.platform]: (byDay.get(row.day)?.[row.platform] ?? 0) + row.count });
  }
  const data = rangeDayKeys(q.range).map((key) => {
    const point: Record<string, string | number> = { label: formatDay(key) };
    for (const platform of platforms) point[platform] = byDay.get(key)?.[platform] ?? 0;
    return point;
  });
  const color = (platform: string) => PLATFORM_COLORS[platform.toUpperCase()] ?? "#9ca3af";
  // Как и на остальных графиках по площадкам — имя площадки заглавными.
  const name = (platform: string) => platform.toUpperCase();

  return (
    <ChartCard
      title={`Ошибки по площадкам — ${lower(q.label)}`}
      hint="Упавшие скачивания и отказы при разборе ссылки по дням (UTC)"
      period={q.period}
      onPeriod={q.setPeriod}
      loading={q.loading}
      error={q.error}
      wide
    >
      {rows.length ? (
        <EChart
          points={data.length}
          pointWidth={BAR_POINT}
          option={categoryOption({
            data,
            type: "bar",
            stack: true,
            series: platforms.map((p) => ({ key: p, name: name(p), color: color(p) })),
          })}
        />
      ) : (
        <EmptyChart>{q.loading ? "Загрузка…" : "За период ошибок нет"}</EmptyChart>
      )}
    </ChartCard>
  );
}

// Ошибки по дням стопкой по категориям. Дни без ошибок — нулями, чтобы ось
// не сжималась.
export function ErrorsTimeseriesChart() {
  const q = usePeriodQuery<ErrorTimeseriesPoint[]>("errors/timeseries");
  const rows = q.data ?? [];
  const categories = Array.from(new Set(rows.map((r) => r.category))).sort();
  const byDay = new Map<string, Record<string, number>>();
  for (const row of rows) byDay.set(row.day, { ...(byDay.get(row.day) ?? {}), [row.category]: row.count });
  const data = rangeDayKeys(q.range).map((key) => {
    const point: Record<string, string | number> = { label: formatDay(key) };
    for (const category of categories) point[category] = byDay.get(key)?.[category] ?? 0;
    return point;
  });

  return (
    <ChartCard
      title={`Ошибки по дням — ${lower(q.label)}`}
      hint="Динамика по категориям (UTC). С 09.11.2026 — и отказы при разборе ссылки, когда до скачивания не дошло."
      period={q.period}
      onPeriod={q.setPeriod}
      loading={q.loading}
      error={q.error}
      wide
    >
      <EChart
        points={data.length}
        pointWidth={LINE_POINT}
        option={categoryOption({
          data,
          type: "line",
          stack: true,
          area: true,
          series: categories.map((c) => ({ key: c, name: c, color: ERROR_COLORS[c] ?? "#9ca3af" })),
        })}
      />
    </ChartCard>
  );
}
