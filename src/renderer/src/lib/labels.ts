import type { TailoringStatus } from '@shared/types'

export const STATUS_LABEL: Record<TailoringStatus, string> = {
  PENDING: 'قيد الانتظار',
  IN_PROGRESS: 'جاري التنفيذ',
  COMPLETED: 'مكتمل',
  DELIVERED: 'تم التسليم',
  CANCELLED: 'ملغي'
}

export const STATUS_TONE: Record<TailoringStatus, 'gray' | 'blue' | 'green' | 'navy' | 'red'> = {
  PENDING: 'gray',
  IN_PROGRESS: 'blue',
  COMPLETED: 'green',
  DELIVERED: 'navy',
  CANCELLED: 'red'
}

export const TX_TYPE_LABEL: Record<string, string> = {
  SALE: 'بيع قماش',
  TAILORING: 'تفصيل',
  EXPENSE: 'مصروف',
  PURCHASE: 'شراء قماش',
  ADJUSTMENT: 'تسوية جرد',
  PAYMENT: 'دفعة عميل'
}

export const TX_TYPE_TONE: Record<string, 'navy' | 'brand' | 'red' | 'gray' | 'amber' | 'blue'> = {
  SALE: 'navy',
  TAILORING: 'brand',
  EXPENSE: 'red',
  PURCHASE: 'gray',
  ADJUSTMENT: 'amber',
  PAYMENT: 'blue'
}

export const MOVEMENT_LABEL: Record<string, string> = {
  OPENING: 'رصيد أول المدة',
  PURCHASE: 'شراء',
  PURCHASE_REVERSAL: 'إلغاء شراء',
  SALE: 'بيع',
  SALE_REVERSAL: 'إلغاء بيع',
  TAILORING_CONSUME: 'استهلاك تفصيل',
  TAILORING_RETURN: 'إرجاع من تفصيل',
  ADJUSTMENT: 'تسوية جرد'
}

export const ENTRY_LABEL: Record<string, string> = {
  RECOGNITION: 'اعتراف بالإيراد (اكتمال)',
  ADJUSTMENT: 'تسوية',
  CANCEL_LOSS: 'خسارة إلغاء'
}

export const PAYMENT_LABEL: Record<string, string> = {
  DEPOSIT: 'عربون',
  PAYMENT: 'دفعة',
  REFUND: 'رد مبلغ'
}
