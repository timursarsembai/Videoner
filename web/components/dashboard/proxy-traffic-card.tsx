"use client";

import type { ProxyTrafficRow } from "@/lib/analytics-api";
import { ChartCard, EmptyChart, useAnalytics } from "./chart-card";
import { formatBytes } from "./format";

// Расход платных прокси по адресам (server/src/lib/proxy-traffic.ts,
// 01.12.2026 — после письма IPRoyal о высокой нагрузке на заказ).
type Totals = { bytes: number; downloads: number; infos: number };
const empty = (): Totals => ({ bytes: 0, downloads: 0, infos: 0 });

function add(map: Map<string, Totals>, r: ProxyTrafficRow) {
  const t = map.get(r.host) ?? empty();
  t.bytes += r.bytes;
  t.downloads += r.downloads;
  t.infos += r.infos;
  map.set(r.host, t);
}

export function ProxyTrafficCard() {
  const q = useAnalytics<ProxyTrafficRow[]>("traffic/proxies");
  const rows = q.data ?? [];
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const weekFrom = new Date(now.getTime() - 6 * 86400000).toISOString().slice(0, 10);
  const monthFrom = today.slice(0, 8) + "01";
  const day = new Map<string, Totals>();
  const week = new Map<string, Totals>();
  const month = new Map<string, Totals>();
  for (const r of rows) {
    if (r.day === today) add(day, r);
    if (r.day >= weekFrom) add(week, r);
    if (r.day >= monthFrom) add(month, r);
  }
  const hosts = [...new Set(rows.map((r) => r.host))].sort(
    (a, b) => (month.get(b)?.bytes ?? 0) - (month.get(a)?.bytes ?? 0),
  );
  const sum = (m: Map<string, Totals>) => [...m.values()].reduce((s, t) => s + t.bytes, 0);
  return (
    <ChartCard
      title="Расход прокси"
      hint={
        "Сколько скачано через каждый платный прокси, включая неудачные попытки. Сутки и месяц — по Гринвичу. " +
        "Запросы сведений о ролике считаются штуками: их вес небольшой, и yt-dlp его не сообщает. Туннель в Казахстан не входит."
      }
      loading={q.loading}
      error={q.error}
    >
      {hosts.length ? (
        <table className="w-full text-sm">
          <thead className="text-xs text-muted-foreground">
            <tr>
              <th className="text-left font-normal">Прокси</th>
              <th className="text-right font-normal">Сегодня</th>
              <th className="text-right font-normal">7 дней</th>
              <th className="text-right font-normal">Этот месяц</th>
              <th className="text-right font-normal">Скачиваний / сведений за месяц</th>
            </tr>
          </thead>
          <tbody className="tabular-nums">
            {hosts.map((h) => (
              <tr key={h}>
                <td>{h}</td>
                <td className="text-right">{formatBytes(day.get(h)?.bytes ?? 0)}</td>
                <td className="text-right">{formatBytes(week.get(h)?.bytes ?? 0)}</td>
                <td className="text-right font-semibold">{formatBytes(month.get(h)?.bytes ?? 0)}</td>
                <td className="text-right">
                  {month.get(h)?.downloads ?? 0} / {month.get(h)?.infos ?? 0}
                </td>
              </tr>
            ))}
            <tr className="border-t border-foreground/10">
              <td>Всего</td>
              <td className="text-right">{formatBytes(sum(day))}</td>
              <td className="text-right">{formatBytes(sum(week))}</td>
              <td className="text-right font-semibold">{formatBytes(sum(month))}</td>
              <td />
            </tr>
          </tbody>
        </table>
      ) : (
        <EmptyChart height={120}>Учёт идёт с 01.12.2026 — данных пока нет</EmptyChart>
      )}
    </ChartCard>
  );
}
