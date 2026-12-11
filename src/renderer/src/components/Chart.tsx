import ReactEChartsCore from 'echarts-for-react/lib/core'
import * as echarts from 'echarts/core'
import { BarChart, LineChart, PieChart } from 'echarts/charts'
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { SeriesPoint } from '@shared/types'
import { egpPlain } from '@shared/money'
import { formatDateAr, monthLabelAr } from '@shared/dates'
import { prefersReducedMotion } from './ui'

echarts.use([BarChart, LineChart, PieChart, GridComponent, LegendComponent, TooltipComponent, CanvasRenderer])

const C = {
  sales: '#1f3a5f',
  tailoring: '#c39a3f',
  expenses: '#d4574e',
  net: '#2a9d6f',
  grid: '#e9edf4',
  text: '#5d6c86'
}

export function bucketLabel(b: string, bucket: 'day' | 'week' | 'month' | 'year'): string {
  if (bucket === 'month') return monthLabelAr(b)
  if (bucket === 'year') return b.slice(0, 4)
  if (bucket === 'week') return `أسبوع ${formatDateAr(b)}`
  const d = new Date(`${b}T00:00:00`)
  return `${d.getDate()}/${d.getMonth() + 1}`
}

/** Stacked revenue bars (fabric / tailoring) + expenses + net-profit line. Values in EGP. */
export function FinanceChart({ data, bucket, height = 300 }: { data: SeriesPoint[]; bucket: 'day' | 'week' | 'month' | 'year'; height?: number }) {
  const toEgp = (p: number) => p / 100
  const animate = !prefersReducedMotion()
  const option = {
    animation: animate,
    animationDuration: 700,
    animationEasing: 'cubicOut',
    textStyle: { fontFamily: 'Cairo, Segoe UI, sans-serif', color: C.text },
    grid: { left: 12, right: 12, top: 36, bottom: 8, containLabel: true },
    legend: { top: 0, right: 0, itemWidth: 12, itemHeight: 12, textStyle: { color: C.text } },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (ps: { axisValueLabel: string; marker: string; seriesName: string; value: number }[]) =>
        `<div style="direction:rtl;text-align:right;font-family:Cairo"><b>${ps[0]?.axisValueLabel ?? ''}</b><br/>` +
        ps.map((p) => `${p.marker} ${p.seriesName}: <b style="direction:ltr;display:inline-block">${egpPlain(Math.round(p.value * 100))}</b>`).join('<br/>') +
        '</div>'
    },
    xAxis: {
      type: 'category',
      inverse: true,
      data: data.map((d) => bucketLabel(d.bucket, bucket)),
      axisLine: { lineStyle: { color: C.grid } },
      axisTick: { show: false },
      axisLabel: { color: C.text, fontSize: 11 }
    },
    yAxis: {
      type: 'value',
      position: 'right',
      splitLine: { lineStyle: { color: C.grid } },
      axisLabel: { color: C.text, fontSize: 11, formatter: (v: number) => (Math.abs(v) >= 1000 ? `${v / 1000}k` : String(v)) }
    },
    series: [
      { name: 'مبيعات القماش', type: 'bar', stack: 'rev', data: data.map((d) => toEgp(d.salesRevenue)), itemStyle: { color: C.sales }, barMaxWidth: 26 },
      { name: 'التفصيل', type: 'bar', stack: 'rev', data: data.map((d) => toEgp(d.tailoringRevenue)), itemStyle: { color: C.tailoring, borderRadius: [4, 4, 0, 0] }, barMaxWidth: 26 },
      { name: 'المصروفات', type: 'bar', data: data.map((d) => toEgp(d.expenses)), itemStyle: { color: C.expenses, opacity: 0.85, borderRadius: [4, 4, 0, 0] }, barMaxWidth: 14 },
      { name: 'صافي الربح', type: 'line', smooth: true, symbolSize: 6, data: data.map((d) => toEgp(d.netProfit)), itemStyle: { color: C.net }, lineStyle: { width: 2.5 } }
    ]
  }
  return <ReactEChartsCore echarts={echarts} option={option} style={{ height }} notMerge lazyUpdate />
}

export function DonutChart({ items, height = 260 }: { items: { name: string; value: number }[]; height?: number }) {
  const palette = ['#1f3a5f', '#c39a3f', '#d4574e', '#2a9d6f', '#6b7fa3', '#9b6bb3', '#e08b3d', '#4aa3b5']
  const animate = !prefersReducedMotion()
  const option = {
    animation: animate,
    animationDuration: 700,
    animationEasing: 'cubicOut',
    textStyle: { fontFamily: 'Cairo, Segoe UI, sans-serif' },
    tooltip: {
      trigger: 'item',
      formatter: (p: { name: string; value: number; percent: number }) =>
        `<div style="direction:rtl;font-family:Cairo">${p.name}<br/><b style="direction:ltr;display:inline-block">${egpPlain(Math.round(p.value * 100))}</b> (${p.percent}%)</div>`
    },
    legend: { orient: 'vertical', right: 0, top: 'middle', textStyle: { color: C.text } },
    color: palette,
    series: [
      {
        type: 'pie',
        radius: ['48%', '72%'],
        center: ['35%', '50%'],
        label: { show: false },
        data: items.map((i) => ({ name: i.name, value: i.value / 100 }))
      }
    ]
  }
  return <ReactEChartsCore echarts={echarts} option={option} style={{ height }} notMerge lazyUpdate />
}
