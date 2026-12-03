import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { verifyWebhookSignature } from './shinobipay.ts';
import { isExactShinobiCredit, isDuplicatePaymentEvent, isDepositAlreadyCredited } from './shinobipay-guards.ts';

test('webhook signature validates exact raw bytes', () => {
  const secret = 'whsec_unit_test_secret';
  const timestamp = Math.floor(Date.now() / 1000);
  const raw = Buffer.from('{"type":"payment_intent.succeeded","data":{"reference":"NP-1"}}');
  const digest = crypto.createHmac('sha256', secret)
    .update(`${timestamp}.${raw.toString('utf8')}`)
    .digest('hex');
  assert.equal(verifyWebhookSignature(raw, `t=${timestamp},v1=${digest}`, secret), true);
  assert.equal(verifyWebhookSignature(Buffer.from(`${raw.toString('utf8')} `), `t=${timestamp},v1=${digest}`, secret), false);
});

test('webhook signature rejects stale timestamps and missing secrets', () => {
  const secret = 'whsec_unit_test_secret';
  const timestamp = Math.floor(Date.now() / 1000) - 301;
  const raw = Buffer.from('{}');
  const digest = crypto.createHmac('sha256', secret)
    .update(`${timestamp}.${raw.toString('utf8')}`)
    .digest('hex');
  assert.equal(verifyWebhookSignature(raw, `t=${timestamp},v1=${digest}`, secret), false);
  assert.equal(verifyWebhookSignature(raw, `t=${timestamp},v1=${digest}`, ''), false);
});

test('credit guard requires succeeded, exact intent/reference, exact merchant amount and GHS', () => {
  const expected = { intentId: 'pi_test', reference: 'NP-test', requestedMinor: 100 };
  const valid = {
    id: 'pi_test', reference: 'NP-test', status: 'succeeded',
    merchant_amount: 100, currency: 'GHS',
  };
  assert.equal(isExactShinobiCredit(valid, expected), true);
  assert.equal(isExactShinobiCredit({ ...valid, merchant_amount: 101 }, expected), false);
  assert.equal(isExactShinobiCredit({ ...valid, currency: 'NGN' }, expected), false);
  assert.equal(isExactShinobiCredit({ ...valid, reference: 'other' }, expected), false);
  assert.equal(isExactShinobiCredit({ ...valid, status: 'unknown' }, expected), false);
});


test('duplicate webhook event ids and already-credited deposits are no-ops', () => {
  assert.equal(isDuplicatePaymentEvent(['evt_1', 'evt_2'], 'evt_2'), true);
  assert.equal(isDuplicatePaymentEvent(['evt_1', 'evt_2'], 'evt_3'), false);
  assert.equal(isDepositAlreadyCredited('completed'), true);
  assert.equal(isDepositAlreadyCredited('pending'), false);
});
