import { describe, expect, it } from 'vitest'
import { formatEGP, formatMeters, lineAmount, parseEGP, parseMeters, perMeter, roundDiv, wacIssueCost } from '../src/shared/money'
import { periodRange, startOfWeek } from '../src/shared/dates'

describe('exact money arithmetic', () => {
  it('rounds half away from zero exactly', () => {
    expect(roundDiv(5, 2)).toBe(3)
    expect(roundDiv(-5, 2)).toBe(-3)
    expect(roundDiv(4, 3)).toBe(1)
    expect(roundDiv(10, 4)).toBe(3)
  })

  it('computes line amounts without floating point error', () => {
    // 0.1 + 0.2 style traps: 3.33 m × 0.30 EGP/m
    expect(lineAmount(333, 30)).toBe(100) // 0.999 EGP → 1.00
    expect(lineAmount(500, 23000)).toBe(115000) // 5 m × 230 = 1150 EGP
    expect(lineAmount(325, 17550)).toBe(57038) // 3.25 × 175.50 = 570.375 → 570.38
  })

  it('weighted average issue never leaves orphan value', () => {
    let qty = 1000
    let value = 100001 // odd piaster
    const a = wacIssueCost(qty, value, 333)
    qty -= 333
    value -= a
    const b = wacIssueCost(qty, value, 333)
    qty -= 333
    value -= b
    const c = wacIssueCost(qty, value, qty) // last piece takes everything left
    expect(a + b + c).toBe(100001)
  })

  it('rejects issuing more than the pool or non-positive quantities', () => {
    expect(() => wacIssueCost(100, 1000, 101)).toThrow()
    expect(() => wacIssueCost(100, 1000, 0)).toThrow()
  })

  it('parses user input (incl. Arabic digits) and refuses bad values', () => {
    expect(parseEGP('125.5')).toBe(12550)
    expect(parseEGP('١٬٢٥٠')).toBe(125000)
    expect(parseEGP('1,250.75')).toBe(125075)
    expect(parseMeters('3.25')).toBe(325)
    expect(parseMeters('٣٫٥')).toBe(350)
    expect(() => parseEGP('1.234')).toThrow()
    expect(() => parseEGP('abc')).toThrow()
    expect(() => parseMeters('')).toThrow()
  })

  it('formats', () => {
    expect(formatEGP(123456)).toBe('1,234.56 ج.م')
    expect(formatEGP(-5)).toBe('-0.05 ج.م')
    expect(formatMeters(350)).toBe('3.50 م')
    expect(perMeter(78750, 500)).toBe(15750)
  })
})

describe('periods', () => {
  it('weeks start on Saturday by default', () => {
    expect(startOfWeek('2026-11-29')).toBe('2026-11-28') // Sunday → previous Saturday
    expect(startOfWeek('2026-11-28')).toBe('2026-11-28')
    expect(periodRange('week', '2026-12-04')).toEqual({ from: '2026-11-28', to: '2026-12-04' })
    expect(periodRange('month', '2026-02-10')).toEqual({ from: '2026-02-01', to: '2026-02-28' })
  })
})
