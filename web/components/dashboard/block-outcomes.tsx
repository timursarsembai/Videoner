"use client";

import type { BlockedOutcomes, OutcomeGroup, PromoStats } from "@/lib/analytics-api";
import { ChartCard, EmptyChart, useAnalytics } from "./chart-card";
import { EChart, categoryOption } from "./echart";

// Связь блокировок бота с ошибками скачивания (вкладка «Пользователи»): за
// всё время, без выбора периода — блокировка считается по состоянию «сейчас».

const OUTCOMES: { key: keyof Omit<OutcomeGroup, "users">; label: string; color: string }[] = [
  { key: "none", label: "Ничего не скачал", color: "#9ca3af" },
  { key: "failedOnly", label: "Только ошибки", color: "#ef4444" },
  { key: "mixed", label: "И ошибки, и удачи", color: "#f59e0b" },
  { key: "okOnly", label: "Только удачно", color: "#22c55e" },
];

const OUTCOMES_HINT =
  "Доля пользователей бота по исходу всех их попыток. Ошибка — упавшее скачивание или отказ при разборе " +
  "ссылки; отказы при разборе привязаны к пользователю только с 12.11.2026, раньше они не видны. " +
  "«Ничего не скачал» — не присылал ссылок или все отказы были до 12.11.2026.";

const pct = (n: number, total: number) => (total ? Math.round((n / total) * 1000) / 10 : 0);

export function BlockedOutcomesChart() {
  const q = useAnalytics<BlockedOutcomes>("users/blocked/outcomes");
  const groups = q.data?.groups;
  const data = groups
    ? [
        { name: `Заблокировали (${groups.blocked.users})`, group: groups.blocked },
        { name: `Остальные (${groups.active.users})`, group: groups.active },
      ].map(({ name, group }) => {
        const row: Record<string, string | number> = { name };
        for (const o of OUTCOMES) {
          row[o.key] = pct(group[o.key], group.users);
          row[`${o.key}N`] = group[o.key];
        }
        return row;
      })
    : [];
  return (
    <ChartCard title="Блокировки и ошибки — за всё время" hint={OUTCOMES_HINT} loading={q.loading} error={q.error}>
      {data.length ? (
        <EChart
          height={220}
          option={(() => {
            const option = categoryOption({
              data,
              labelKey: "name",
              type: "bar",
              stack: true,
              horizontal: true,
              series: OUTCOMES.map((o) => ({ key: o.key, name: o.label, color: o.color })),
            }) as Record<string, unknown>;
            option.xAxis = { type: "value", min: 0, max: 100, axisLabel: { formatter: "{value}%" } };
            option.tooltip = {
              trigger: "axis",
              formatter: (items: { dataIndex: number; marker: string; seriesName: string; seriesIndex: number; value: number }[]) => {
                const row = data[items[0]?.dataIndex ?? 0];
                return [
                  String(row.name),
                  ...items.map((i) => `${i.marker}${i.seriesName}: ${i.value}% (${row[`${OUTCOMES[i.seriesIndex].key}N`]} чел.)`),
                ].join("<br/>");
              },
            };
            return option;
          })()}
        />
      ) : (
        <EmptyChart height={220}>Нет данных</EmptyChart>
      )}
    </ChartCard>
  );
}

export function BlockedPlatformsChart() {
  const q = useAnalytics<BlockedOutcomes>("users/blocked/outcomes");
  const data = (q.data?.platforms ?? []).map((p) => ({ ...p, name: p.platform.toUpperCase() }));
  return (
    <ChartCard
      title="Где качали заблокировавшие — за всё время"
      hint="Попытки тех, кто сейчас заблокировал бота: удачные скачивания и ошибки по площадкам. В подсказке — сколько человек пробовали площадку."
      loading={q.loading}
      error={q.error}
    >
      {data.length ? (
        <EChart
          height={Math.max(160, data.length * 36 + 60)}
          option={(() => {
            const option = categoryOption({
              data,
              labelKey: "name",
              type: "bar",
              stack: true,
              horizontal: true,
              series: [
                { key: "ok", name: "Удачно", color: "#22c55e" },
                { key: "failed", name: "Ошибки", color: "#ef4444" },
              ],
            }) as Record<string, unknown>;
            option.tooltip = {
              trigger: "axis",
              formatter: (items: { dataIndex: number; marker: string; seriesName: string; value: number }[]) => {
                const row = data[items[0]?.dataIndex ?? 0];
                return [`${row.name} · ${row.users ?? 0} чел.`, ...items.map((i) => `${i.marker}${i.seriesName}: ${i.value}`)].join("<br/>");
              },
            };
            return option;
          })()}
        />
      ) : (
        <EmptyChart height={160}>Заблокировавшие ничего не пробовали скачать</EmptyChart>
      )}
    </ChartCard>
  );
}

// Подсказки после скачивания в боте (bot/src/promo.ts): не стали ли из-за них
// чаще блокировать бота. Сравнение — дни, когда человек скачивал без
// подсказки.
export const PROMO_LABELS: Record<string, string> = {
  reddit: "Теперь и Reddit",
  extension: "Расширение",
  channel: "Канал новостей",
  group: "Бот в группе",
  audio: "-audio → mp3",
  inline: "Видео в любой чат",
  share: "Расскажите друзьям",
  donate: "Поддержать проект",
  survey: "Опрос: расшифровка видео",
  "survey-again": "Опрос: повтор через неделю",
};

export function PromoBlocksCard() {
  const q = useAnalytics<PromoStats>("users/promo");
  const d = q.data;
  const shown = d?.keys.reduce((n, k) => n + k.shown, 0) ?? 0;
  const blocked = d?.keys.reduce((n, k) => n + k.blocked, 0) ?? 0;
  return (
    <ChartCard
      title="Подсказки после скачивания и блокировки"
      hint={
        "Сколько раз бот показал каждую подсказку и сколько из увидевших заблокировали бота в течение 48 часов. " +
        "Для сравнения — дни без подсказки: человек скачивал в боте и подсказку не получал; заблокировал ли он бота " +
        "в 48 часов после этого. Считается с первого показа."
      }
      loading={q.loading}
      error={q.error}
    >
      {d && d.keys.length ? (
        <div className="space-y-3 text-sm">
          <p>
            После подсказки: <b>{pct(blocked, shown)}%</b> ({blocked} из {shown}) · без подсказки:{" "}
            <b>{pct(d.baseline.blocked, d.baseline.days)}%</b> ({d.baseline.blocked} из {d.baseline.days} дней)
          </p>
          <table className="w-full">
            <thead className="text-muted-foreground">
              <tr>
                <th className="text-left font-normal">Подсказка</th>
                <th className="text-right font-normal">Показов</th>
                <th className="text-right font-normal">Заблокировали за 48 ч</th>
              </tr>
            </thead>
            <tbody>
              {d.keys.map((k) => (
                <tr key={k.key}>
                  <td>{PROMO_LABELS[k.key] ?? k.key}</td>
                  <td className="text-right tabular-nums">{k.shown}</td>
                  <td className="text-right tabular-nums">
                    {k.blocked} ({pct(k.blocked, k.shown)}%)
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyChart height={120}>Подсказок ещё не было</EmptyChart>
      )}
    </ChartCard>
  );
}
