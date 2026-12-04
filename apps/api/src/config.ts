import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const blank = (v: unknown) => (v === '' ? undefined : v);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  /** Runtime connection as the least-privileged `hotel_app` role (RLS applies). */
  DATABASE_URL: z.string().url(),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_TTL: z.string().default('10h'),
  REDIS_URL: z.string().url().optional(),
  QUEUES_ENABLED: bool.default('true'),
  /** Shared secret for the HQ integration worker (sent as a bearer token). */
  WORKER_TOKEN: z.string().min(32, 'WORKER_TOKEN must be at least 32 characters'),
  WORKER_CLAIM_LEASE_SECONDS: z.coerce.number().int().min(30).default(300),
  IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().positive().default(24 * 30),
  ENABLE_DEV_ENDPOINTS: bool.default('false'),
  /**
   * Lets the front-desk day close run past the property's calendar date. Only
   * the automated tests set it, because they close several days in a row.
   */
  ALLOW_FUTURE_DAY_CLOSE: bool.default('false'),
  CORS_ORIGINS: z.string().optional(),
  /**
   * Guest emails (booking confirmation with pro forma, receipts and policies).
   * smtp://user:pass@host:587 or smtps://…:465. Without it, emails wait in the
   * outbox as "not sent yet" and the reservation screen says so.
   */
  SMTP_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),
  MAIL_FROM: z.preprocess((v) => (v === '' ? undefined : v), z.string().default('YeaStay Reservations <reservations@yeastay.local>')),
  /** Turns the background email sender off (tests send by calling it directly). */
  EMAIL_SENDER_ENABLED: bool.default('true'),

  /**
   * M-PESA Express / STK push through Safaricom Daraja (INT-01). Prompts are
   * switched on only when the consumer key, secret, passkey and callback
   * address are all set. Sandbox defaults: shortcode 174379, paybill.
   */
  MPESA_ENV: z.preprocess(blank, z.enum(['sandbox', 'production']).default('sandbox')),
  MPESA_BASE_URL: z.preprocess(blank, z.string().url().optional()),
  MPESA_CONSUMER_KEY: z.preprocess(blank, z.string().min(8).optional()),
  MPESA_CONSUMER_SECRET: z.preprocess(blank, z.string().min(8).optional()),
  MPESA_PASSKEY: z.preprocess(blank, z.string().min(8).optional()),
  /** Default shortcode when a property has no till set up; 174379 on the sandbox. */
  MPESA_SHORTCODE: z.preprocess(blank, z.string().regex(/^\d{5,8}$/).optional()),
  /** CustomerPayBillOnline (paybill) or CustomerBuyGoodsOnline (till). */
  MPESA_TRANSACTION_TYPE: z.preprocess(blank, z.enum(['CustomerPayBillOnline', 'CustomerBuyGoodsOnline']).default('CustomerPayBillOnline')),
  /** Receiving party: the till number for Buy Goods; defaults to the shortcode. */
  MPESA_PARTY_B: z.preprocess(blank, z.string().regex(/^\d{5,8}$/).optional()),
  /**
   * Daraja keys per store/business shortcode, for properties with their own
   * tills (JSON): {"<shortcode>": {"consumerKey": "…", "consumerSecret": "…", "passkey": "…"}}.
   * A shortcode not listed uses MPESA_CONSUMER_KEY/SECRET/PASSKEY.
   */
  MPESA_STORES: z.preprocess(
    (v) => {
      if (v === '' || v == null) return {};
      if (typeof v !== 'string') return v;
      try {
        return JSON.parse(v);
      } catch {
        return v; // reported as invalid below
      }
    },
    z.record(z.string().regex(/^\d{5,8}$/), z.object({ consumerKey: z.string().min(8), consumerSecret: z.string().min(8), passkey: z.string().min(8) }).strict()),
  ).default({}),
  /** Public HTTPS address of this stack, e.g. https://yeastay-test.duckdns.org (callbacks land on it). */
  MPESA_CALLBACK_BASE_URL: z.preprocess(blank, z.string().url().optional()),
  /** Secret part of the callback path; Daraja does not sign callbacks. */
  MPESA_CALLBACK_TOKEN: z.preprocess(blank, z.string().regex(/^[A-Za-z0-9_-]{24,128}$/).optional()),
  /** Background check of prompts whose callback never came (tests call it directly). */
  MPESA_SWEEP_ENABLED: bool.default('true'),
});

export type AppConfig = z.infer<typeof schema>;

export const APP_CONFIG = Symbol('APP_CONFIG');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  return parsed.data;
}
