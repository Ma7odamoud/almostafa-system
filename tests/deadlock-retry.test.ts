import { describe, expect, it } from 'vitest'
import { AppError, isDeadlockError, translateSqlError, withDeadlockRetry } from '../src/main/db/sqlserver'
import { OpContext } from '../src/main/sync/context'

describe('SQL Server deadlock auto-retry', () => {
  it('detects SQL Server deadlock error 1205 in direct, nested, and message forms', () => {
    expect(isDeadlockError({ number: 1205, message: 'deadlock' })).toBe(true)
    expect(isDeadlockError({ originalError: { info: { number: 1205 } } })).toBe(true)
    expect(
      isDeadlockError(
        new Error('Transaction (Process ID 56) was deadlocked on lock resources with another process and has been chosen as the deadlock victim. Rerun the transaction.')
      )
    ).toBe(true)

    expect(isDeadlockError({ number: 2627, message: 'UNIQUE KEY violation' })).toBe(false)
    expect(isDeadlockError(new AppError('deadlock'))).toBe(false)
    expect(isDeadlockError(null)).toBe(false)
  })

  it('silently retries transient deadlocks and resolves on a subsequent attempt', async () => {
    let attempts = 0
    const res = await withDeadlockRetry(
      async () => {
        attempts++
        if (attempts < 3) {
          throw Object.assign(new Error('Transaction (Process ID 56) was deadlocked on lock resources'), { number: 1205 })
        }
        return 'ok'
      },
      3,
      0
    )
    expect(res).toBe('ok')
    expect(attempts).toBe(3)
  })

  it('does not retry non-deadlock errors', async () => {
    let attempts = 0
    await expect(
      withDeadlockRetry(
        async () => {
          attempts++
          throw Object.assign(new Error('duplicate key'), { number: 2627 })
        },
        3,
        0
      )
    ).rejects.toThrow('duplicate key')
    expect(attempts).toBe(1)
  })

  it('stops after maxRetries and translates remaining deadlock to friendly Arabic AppError', async () => {
    let attempts = 0
    let caught: unknown
    try {
      await withDeadlockRetry(
        async () => {
          attempts++
          throw Object.assign(new Error('Transaction was deadlocked'), { number: 1205 })
        },
        2,
        0
      )
    } catch (e) {
      caught = e
    }
    expect(attempts).toBe(3)
    const translated = translateSqlError(caught)
    expect(translated).toBeInstanceOf(AppError)
    expect(translated.message).toContain('قاعدة البيانات مشغولة')
  })

  it('resets OpContext state cleanly so a deadlocked transaction can retry without txCount or allocation errors', () => {
    const ctx = new OpContext(
      'replay',
      {
        opId: 'op-1',
        kind: 'fabrics.create',
        payload: {},
        businessDate: '2026-12-12',
        recordedAt: '2026-12-12 01:00:00',
        device: 'shop'
      },
      [['fabrics', 10, 'uid-10']]
    )
    ctx.allocations.push(['fabrics', 10, 'uid-10'])
    ctx.notices.push('notice')
    expect(ctx.take('fabrics')).toEqual(['fabrics', 10, 'uid-10'])

    ctx.reset()
    expect(ctx.allocations).toEqual([])
    expect(ctx.notices).toEqual([])
    expect(ctx.take('fabrics')).toEqual(['fabrics', 10, 'uid-10'])
  })
})
