import { useState } from 'react'
import { CheckCircle2, RotateCcw, Undo2 } from 'lucide-react'
import type { AppStatus } from '@shared/types'
import { api, notifyChanged, useAsync } from '../lib/api'
import { Badge, Button, Card, ErrorBox, Notice, PageHeader, useAction, useUi } from '../components/ui'

interface ConflictItem {
  type: 'refused' | 'review'
  id: number
  opId: string
  kind: string
  label: string
  reason: string
  device: string
  recordedAt: string | null
  businessDate: string | null
  waiting: number
}

const DEVICE: Record<string, string> = { SHOP: 'جهاز المحل', HOME: 'جهاز البيت' }

/** Sync conflicts: shop operations the cloud refused, and applied operations that need a look. */
export function SyncConflicts({ status }: { status: AppStatus }) {
  const list = useAsync(() => api<{ items: ConflictItem[]; cloudError: string | null }>('conflicts.list'), [])
  const items = list.data?.items ?? []
  const refused = items.filter((i) => i.type === 'refused')
  const review = items.filter((i) => i.type === 'review')
  const home = status.mode === 'cloud'
  return (
    <>
      <PageHeader title="تعارضات المزامنة" subtitle="عمليات محتاجة قرارك علشان المحل والسحابة يفضلوا متطابقين" />
      {list.error && <ErrorBox>{list.error}</ErrorBox>}
      {list.data?.cloudError && (
        <div className="mb-4">
          <Notice tone="warn">ما قدرناش نوصل للسحابة دلوقتي، فظاهر هنا اللي في المحل بس. {list.data.cloudError}</Notice>
        </div>
      )}
      {list.data && items.length === 0 && (
        <Card>
          <div className="flex items-center gap-2 text-emerald-700">
            <CheckCircle2 className="size-5" /> ما فيش تعارضات. كل حاجة متطابقة.
          </div>
        </Card>
      )}
      <div className="flex flex-col gap-4">
        {refused.length > 0 && (
          <Card title="عمليات من المحل السحابة رفضتها">
            <p className="mb-3 text-[13px] leading-6 text-ink-500">
              العملية دي اتسجلت في المحل، بس حاجة اتغيرت في السحابة وانت أوفلاين (مثلاً من جهاز البيت)، فما ينفعش تتنفذ هناك زي ما هي. العمليات المعتمدة عليها مستنية، والباقي بيتبعت عادي.
            </p>
            <div className="flex flex-col gap-3">
              {refused.map((i) => (
                <RefusedRow key={`r${i.id}`} item={i} canDecide={!home} onDone={list.reload} />
              ))}
            </div>
          </Card>
        )}
        {review.length > 0 && (
          <Card title="عمليات اتسجلت ومحتاجة مراجعة">
            <p className="mb-3 text-[13px] leading-6 text-ink-500">
              العملية اتسجلت في المحل وفي السحابة، بس فيه حاجة لازم تبص عليها، زي رصيد قماش بقى أقل من صفر. صلّحها من الشاشات العادية (جرد، أو إلغاء فاتورة)، وبعدين دوس "تمت المراجعة".
            </p>
            <div className="flex flex-col gap-3">
              {review.map((i) => (
                <ReviewRow key={`v${i.id}`} item={i} onDone={list.reload} />
              ))}
            </div>
          </Card>
        )}
      </div>
    </>
  )
}

function Meta({ item }: { item: ConflictItem }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink-500">
      <Badge tone="navy">{item.label}</Badge>
      <span>{DEVICE[item.device] ?? item.device}</span>
      {item.recordedAt && <span>· {item.recordedAt}</span>}
      {item.waiting > 0 && <Badge tone="amber">{item.waiting} عمليات مستنياها</Badge>}
    </div>
  )
}

function RefusedRow({ item, canDecide, onDone }: { item: ConflictItem; canDecide: boolean; onDone: () => void }) {
  const { busy, run } = useAction()
  const { confirm, toast } = useUi()
  const [which, setWhich] = useState<'retry' | 'drop' | null>(null)
  return (
    <div className="rounded-lg border border-red-200 bg-red-50/40 p-3">
      <Meta item={item} />
      <p className="mt-2 text-[14px] leading-7 text-ink-800">{item.reason}</p>
      {canDecide ? (
        <div className="mt-2 flex flex-wrap gap-2">
          <Button
            size="sm"
            icon={<RotateCcw className="size-4" />}
            loading={busy && which === 'retry'}
            onClick={() => (setWhich('retry'), run(async () => (await api('conflicts.retry', { seq: item.id }), toast('اتبعتت تاني'), notifyChanged(), onDone())))}
          >
            جرّب تاني
          </Button>
          <Button
            size="sm"
            variant="danger"
            icon={<Undo2 className="size-4" />}
            loading={busy && which === 'drop'}
            onClick={async () => {
              const ok = await confirm({
                title: 'إلغاء العملية دي من المحل',
                body:
                  'العملية دي هتتلغي من المحل، والمحل هياخد نسخة السحابة من البيانات اللي كانت بتغيرها.' +
                  (item.waiting > 0 ? ` و${item.waiting} عمليات معتمدة عليها هتتلغي معاها.` : '') +
                  ' محتاج النت يكون شغال.'
              })
              if (ok) {
                setWhich('drop')
                await run(async () => (await api('conflicts.drop', { seq: item.id }), toast('العملية اتلغت'), notifyChanged(), onDone()))
              }
            }}
          >
            الغيها من المحل
          </Button>
        </div>
      ) : (
        <p className="mt-2 text-[12px] text-ink-500">القرار ده من جهاز المحل، لأن العملية مستنية هناك.</p>
      )}
    </div>
  )
}

function ReviewRow({ item, onDone }: { item: ConflictItem; onDone: () => void }) {
  const { busy, run } = useAction()
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50/40 p-3">
      <Meta item={item} />
      <p className="mt-2 text-[14px] leading-7 text-ink-800">{item.reason}</p>
      <div className="mt-2">
        <Button size="sm" icon={<CheckCircle2 className="size-4" />} loading={busy} onClick={() => run(async () => (await api('conflicts.review', { id: item.id }), onDone()))}>
          تمت المراجعة
        </Button>
      </div>
    </div>
  )
}
