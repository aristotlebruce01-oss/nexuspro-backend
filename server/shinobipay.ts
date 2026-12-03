import crypto from 'node:crypto';

export type ShinobiIntent = {
  id?: string;
  status?: string;
  amount?: number;
  merchant_amount?: number;
  fee_charged_to_customer?: number;
  referral_commission_minor?: number;
  currency?: string;
  reference?: string;
  client_secret?: string;
  checkout_url?: string;
  next_action?: Record<string, unknown>;
  failure_reason?: string;
  [key: string]: unknown;
};

export class ShinobiPayError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfter?: number;
  readonly intentId?: string;
  readonly checkoutCredential?: string;
  readonly checkoutUrl?: string;
  readonly retryable: boolean;

  constructor(message: string, options: {
    status: number;
    code?: string;
    retryAfter?: number;
    intentId?: string;
    checkoutCredential?: string;
    checkoutUrl?: string;
    retryable?: boolean;
  }) {
    super(message);
    this.name = 'ShinobiPayError';
    this.status = options.status;
    this.code = options.code;
    this.retryAfter = options.retryAfter;
    this.intentId = options.intentId;
    this.checkoutCredential = options.checkoutCredential;
    this.checkoutUrl = options.checkoutUrl;
    this.retryable = Boolean(options.retryable);
  }
}

function getSecretKey(): string {
  const key = process.env.SHINOBIPAY_SECRET_KEY?.trim() || '';
  if (!key || !key.startsWith('sk_live_')) {
    throw new ShinobiPayError('ShinobiPay live credentials are not configured. Please contact support.', { status: 503 });
  }
  return key;
}

function getApiBase(): string {
  const configured = process.env.SHINOBIPAY_API_BASE?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  const legacy = process.env.SHINOBIPAY_API_URL?.trim() || 'https://akwapayapi.onrender.com';
  const normalized = legacy.replace(/\/+$/, '');
  return normalized.endsWith('/v1') ? normalized : `${normalized}/v1`;
}

async function request<T>(
  path: string,
  options: { method?: string; body?: unknown; idempotencyKey?: string; clientSecret?: string } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${getSecretKey()}`,
    Accept: 'application/json',
  };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;

  const url = new URL(`${getApiBase()}${path.startsWith('/') ? path : `/${path}`}`);
  if (options.clientSecret) url.searchParams.set('cs', options.clientSecret);

  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new ShinobiPayError('ShinobiPay could not be reached. The payment outcome may be unknown; do not pay again.', {
      status: 503, retryable: true,
    });
  }

  const data = await response.json().catch(() => ({})) as Record<string, any>;
  if (!response.ok) {
    const err = data?.error;
    const message = typeof err === 'string'
      ? err
      : typeof err?.message === 'string'
        ? err.message
        : 'ShinobiPay could not complete the request.';
    throw new ShinobiPayError(message, {
      status: response.status,
      code: typeof err?.code === 'string' ? err.code : undefined,
      retryAfter: Number(response.headers.get('retry-after')) || undefined,
      intentId: typeof err?.intent_id === 'string' ? err.intent_id
        : typeof data.intent_id === 'string' ? data.intent_id
        : typeof data.payment_intent_id === 'string' ? data.payment_intent_id : undefined,
      checkoutCredential: typeof err?.client_secret === 'string' ? err.client_secret :
        typeof err?.checkout_credential === 'string' ? err.checkout_credential :
        typeof data.client_secret === 'string' ? data.client_secret
        : typeof data.checkout_credential === 'string' ? data.checkout_credential : undefined,
      checkoutUrl: typeof err?.checkout_url === 'string' ? err.checkout_url
        : typeof data.checkout_url === 'string' ? data.checkout_url : undefined,
      retryable: Boolean(err?.retryable_by_customer) || response.status >= 500 || response.status === 429,
    });
  }
  return data as T;
}

export function createIntent(payload: Record<string, unknown>, idempotencyKey: string): Promise<ShinobiIntent> {
  if (!idempotencyKey) throw new Error('A payment idempotency key is required.');
  return request<ShinobiIntent>('/payment_intents', {
    method: 'POST',
    body: payload,
    idempotencyKey,
  });
}

export function getIntent(intentId: string): Promise<ShinobiIntent> {
  return request<ShinobiIntent>(`/payment_intents/${encodeURIComponent(intentId)}`);
}

export function verifyNumber(phone: string, amountMinor: number): Promise<Record<string, unknown>> {
  return request<Record<string, unknown>>('/verify-number', {
    method: 'POST',
    body: { phone, amount: amountMinor },
  });
}

export function startMomoPrompt(intentId: string, clientSecret: string, idempotencyKey: string): Promise<Record<string, unknown>> {
  return request<Record<string, unknown>>(`/checkout/${encodeURIComponent(intentId)}/momo`, {
    method: 'POST',
    clientSecret,
    idempotencyKey,
    body: {},
  });
}

export function verifyWebhookSignature(rawBody: Buffer, signatureHeader: string | undefined, secret?: string): boolean {
  const webhookSecret = (secret ?? process.env.SHINOBIPAY_WEBHOOK_SECRET ?? '').trim();
  if (!webhookSecret || !signatureHeader) return false;

  const parts: Record<string, string> = {};
  for (const item of signatureHeader.split(',')) {
    const index = item.indexOf('=');
    if (index > 0) parts[item.slice(0, index).trim()] = item.slice(index + 1).trim();
  }
  const timestamp = Number(parts.t);
  const signature = parts.v1 ?? '';
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > 300 || !/^[a-f0-9]{64}$/i.test(signature)) {
    return false;
  }
  const expected = crypto.createHmac('sha256', webhookSecret)
    .update(`${timestamp}.${rawBody.toString('utf8')}`)
    .digest();
  const supplied = Buffer.from(signature, 'hex');
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}
