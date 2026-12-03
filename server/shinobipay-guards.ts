import type { ShinobiIntent } from './shinobipay.ts';

export function isExactShinobiCredit(
  intent: ShinobiIntent,
  expected: { intentId: string; reference: string; requestedMinor: number },
): boolean {
  return intent.status === 'succeeded' &&
    intent.id === expected.intentId &&
    intent.reference === expected.reference &&
    intent.currency === 'GHS' &&
    Number.isInteger(intent.merchant_amount) &&
    intent.merchant_amount === expected.requestedMinor;
}


export function isDuplicatePaymentEvent(existingEventIds: readonly string[], eventId: string): boolean {
  return existingEventIds.includes(eventId);
}

export function isDepositAlreadyCredited(status: string): boolean {
  return status === 'completed';
}
