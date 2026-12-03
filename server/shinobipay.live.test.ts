import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { createIntent, getIntent } from './shinobipay.ts';

const enabled = process.env.RUN_SHINOBIPAY_LIVE_TEST === 'true';

test('LIVE ONLY: GH₵1 ShinobiPay hosted checkout round-trip (requires manual approval)', {
  skip: !enabled,
  timeout: 15 * 60 * 1000,
}, async () => {
  const phone = process.env.SHINOBIPAY_LIVE_TEST_PHONE?.trim();
  const network = process.env.SHINOBIPAY_LIVE_TEST_NETWORK?.trim();
  assert.ok(phone, 'Set SHINOBIPAY_LIVE_TEST_PHONE to a real MoMo number.');
  assert.ok(['MTN', 'Telecel', 'AirtelTigo'].includes(network ?? ''),
    'SHINOBIPAY_LIVE_TEST_NETWORK must be MTN, Telecel, or AirtelTigo.');
  assert.ok(process.env.SHINOBIPAY_SECRET_KEY?.startsWith('sk_live_'),
    'A live ShinobiPay secret is required; this test spends real money.');

  const reference = `NEXUSPRO-LIVE-1GHS-${Date.now()}`;
  const intent = await createIntent({
    amount: 100,
    currency: 'GHS',
    method: 'mobile_money',
    network,
    customer: { phone },
    reference,
    description: 'NexusPro explicitly enabled live integration test',
  }, crypto.randomUUID());

  assert.ok(intent.id, 'The live API must return an intent id.');
  assert.ok(intent.checkout_url, 'The live API must return hosted checkout URL.');
  assert.equal(intent.currency, 'GHS');
  assert.equal(intent.merchant_amount, 100);
  process.stdout.write(`Open and approve this real GH₵1 checkout: ${intent.checkout_url}\n`);

  const deadline = Date.now() + 15 * 60 * 1000;
  let status = intent.status;
  while (Date.now() < deadline && status !== 'succeeded' && status !== 'failed') {
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const current = await getIntent(intent.id);
    status = current.status;
    if (status === 'succeeded') {
      assert.equal(current.currency, 'GHS');
      assert.equal(current.merchant_amount, 100);
      assert.equal(current.reference, reference);
    }
  }
  assert.equal(status, 'succeeded', `Live payment did not succeed (final status: ${status}).`);
});
