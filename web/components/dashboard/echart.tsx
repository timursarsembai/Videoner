"use client";

import { useEffect, useRef, useState } from "react";
import { BarChart, LineChart, PieChart } from "echarts/charts";
import { DataZoomComponent, GridComponent, LegendComponent, TooltipComponent } from "echarts/components";
import * as echarts from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import type { EChartsCoreOption } from "echarts/core";

// Все графики дашборда рисует Apache ECharts (решение владельца 14.12.2026).
// Подключаем только нужные части — так файл в несколько раз меньше полного.
echarts.use([BarChart, LineChart, PieChart, GridComponent, TooltipComponent, LegendComponent, DataZoomComponent, CanvasRenderer]);

export type ChartOption = EChartsCoreOption;

// Цвет подписей — цвет текста страницы: так график сам подстраивается под
// светлую и тёмную тему (next-themes меняет класс у <html>).
function useTextColor(ref: React.RefObject<HTMLDivElement | null>) {
  const [color, setColor] = useState("#6b7280");
  useEffect(() => {
    const read = () => ref.current && setColor(getComputedStyle(ref.current).color);
    read();
    const observer = new MutationObserver(read);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
    return () => observer.disconnect();
  }, [ref]);
  return color;
}

// Оси и сетка в общем стиле: пунктир сетки, подписи цветом текста.
function themed(option: ChartOption, color: string): ChartOption {
  const axis = (a: unknown) => {
    const list = Array.isArray(a) ? a : a ? [a] : [];
    return list.map((x: Record<string, unknown>) => ({
      ...x,
      axisLabel: { color, fontSize: 12, hideOverlap: true, ...(x.axisLabel as object) },
      axisLine: { lineStyle: { color, opacity: 0.4 } },
      axisTick: { lineStyle: { color, opacity: 0.4 } },
      splitLine: { lineStyle: { type: "dashed", color, opacity: 0.15 } },
    }));
  };
  const o = option as Record<string, unknown>;
  return {
    animationDuration: 300,
    textStyle: { fontFamily: "inherit" },
    ...o,
    ...(o.xAxis ? { xAxis: axis(o.xAxis) } : {}),
    ...(o.yAxis ? { yAxis: axis(o.yAxis) } : {}),
    ...(o.legend ? { legend: { textStyle: { color, fontSize: 12 }, itemWidth: 10, itemHeight: 10, ...(o.legend as object) } } : {}),
    tooltip: { confine: true, ...(o.tooltip as object) },
    // Подписи у кругов — тоже цветом текста, иначе в тёмной теме их не видно.
    ...(Array.isArray(o.series)
      ? {
          series: o.series.map((x: Record<string, unknown>) =>
            x.type === "pie" ? { ...x, label: { color, ...(x.label as object) } } : x,
          ),
        }
      : {}),
  };
}

// Один график. Если точек больше, чем помещается по ширине (points ×
// pointWidth), показываем правый край — самые свежие дни, — а остальное
// листается: пальцем, перетаскиванием мышью, колесом с Shift или ползунком
// снизу. Ось Y при этом стоит на месте.
export function EChart({
  option,
  height = 280,
  points = 0,
  pointWidth = 0,
}: {
  option: ChartOption;
  height?: number;
  points?: number;
  pointWidth?: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | null>(null);
  const [width, setWidth] = useState(0);
  const color = useTextColor(box);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const instance = echarts.init(el, undefined, { renderer: "canvas" });
    chart.current = instance;
    const observer = new ResizeObserver(() => {
      instance.resize();
      setWidth(el.clientWidth);
    });
    observer.observe(el);
    setWidth(el.clientWidth);
    return () => {
      observer.disconnect();
      instance.dispose();
      chart.current = null;
    };
  }, []);

  // Сколько точек видно разом; ширину считаем с запасом под ось Y.
  const visible = pointWidth && width ? Math.max(2, Math.floor((width - 70) / pointWidth)) : 0;
  const scroll = points > 0 && visible > 0 && points > visible;

  useEffect(() => {
    if (!chart.current || !width) return;
    const o = themed(option, color) as Record<string, unknown>;
    const grid = (o.grid as object) ?? {};
    const full: Record<string, unknown> = {
      ...o,
      grid: { left: 8, right: 16, top: 16, bottom: 8, containLabel: true, ...grid, ...(scroll ? { bottom: o.legend ? 64 : 40 } : {}) },
    };
    if (scroll) {
      const zoom = { xAxisIndex: 0, startValue: points - visible, endValue: points - 1, zoomLock: true, filterMode: "none" };
      full.dataZoom = [
        { type: "inside", ...zoom, zoomOnMouseWheel: false, moveOnMouseMove: true, moveOnMouseWheel: "shift" },
        { type: "slider", ...zoom, height: 14, bottom: o.legend ? 30 : 8, showDetail: false, brushSelect: false, borderColor: "transparent" },
      ];
    }
    chart.current.setOption(full, { notMerge: true });
  }, [option, color, width, scroll, points, visible]);

  return <div ref={box} className={scroll ? "cursor-grab" : ""} style={{ width: "100%", height }} />;
}

// Тонкие помощники для частых видов графиков.

export interface Series {
  key: string;
  name: string;
  color: string;
}

type Row = Record<string, string | number>;

// Линии, столбики или области по категориям (дни, недели, языки). stack —
// стопкой; horizontal — столбики лёжа, первая категория сверху.
export function categoryOption({
  data,
  labelKey = "label",
  series,
  type,
  stack = false,
  area = false,
  horizontal = false,
  legend = true,
  yUnit,
  valueFormatter,
  rounded = false,
}: {
  data: Row[];
  labelKey?: string;
  series: Series[];
  type: "line" | "bar";
  stack?: boolean;
  area?: boolean;
  horizontal?: boolean;
  legend?: boolean;
  yUnit?: string;
  valueFormatter?: (value: number) => string;
  rounded?: boolean;
}): ChartOption {
  const category = { type: "category", data: data.map((d) => d[labelKey]), ...(horizontal ? { inverse: true } : {}) };
  const value = {
    type: "value",
    minInterval: yUnit ? undefined : 1,
    ...(yUnit ? { axisLabel: { formatter: `{value} ${yUnit}` } } : {}),
  };
  return {
    color: series.map((s) => s.color),
    legend: legend && series.length > 1 ? { bottom: 0, data: series.map((s) => s.name) } : undefined,
    grid: legend && series.length > 1 ? { bottom: 32 } : {},
    tooltip: { trigger: "axis", ...(valueFormatter ? { valueFormatter } : {}) },
    xAxis: horizontal ? value : { ...category, axisLabel: { hideOverlap: true } },
    yAxis: horizontal ? { ...category, axisLabel: { interval: 0 } } : value,
    series: series.map((s) => ({
      type,
      name: s.name,
      data: data.map((d) => Number(d[s.key] ?? 0)),
      itemStyle: { color: s.color, ...(rounded && !stack ? { borderRadius: [4, 4, 0, 0] } : {}) },
      ...(stack ? { stack: "total" } : {}),
      ...(type === "line" ? { smooth: true, showSymbol: false, lineStyle: { width: 2, color: s.color } } : {}),
      ...(area ? { areaStyle: { opacity: 0.5 } } : {}),
      emphasis: { focus: "series" },
    })),
  };
}

// Круговая диаграмма: подпись «имя: значение».
export function pieOption(items: { name: string; value: number; color: string }[], format: (v: number) => string = String): ChartOption {
  return {
    tooltip: { trigger: "item", valueFormatter: (v: number) => format(v) },
    series: [
      {
        type: "pie",
        radius: "65%",
        data: items.map((i) => ({ name: i.name, value: i.value, itemStyle: { color: i.color } })),
        label: { formatter: (p: { name: string; value: number }) => `${p.name}: ${format(p.value)}` },
      },
    ],
  };
}
