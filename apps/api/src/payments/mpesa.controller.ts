import { BadRequestException, Body, Controller, Get, Headers, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { CurrentProperty, PropertyScoped, Public, RequirePermission } from '../auth/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { Amount, CurrentPropertyT } from '../frontoffice/common';
import { IDEMPOTENCY_HEADER, Idempotent } from '../idempotency/idempotency';
import { MpesaC2bService } from './c2b.service';
import { MpesaService } from './mpesa.service';

const Phone = z.string().trim().min(9).max(20);
const CheckPrompt = z.object({ phone: Phone, amount: Amount.nullish() }).strict();
const FolioPrompt = z.object({ phone: Phone, amount: Amount }).strict();
const Resolve = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('paid'), receiptNumber: z.string().trim().regex(/^[A-Za-z0-9]{8,12}$/, 'the 10-character M-PESA code') }),
  z.object({ outcome: z.literal('failed'), reason: z.string().trim().min(3).max(500) }),
]);
const Digits = z.string().trim().regex(/^\d{5,8}$/, '5 to 8 digits');
const TillBody = z
  .object({
    name: z.string().trim().min(2).max(60),
    kind: z.enum(['till', 'paybill']),
    shortcode: Digits,
    tillNumber: Digits.nullish(),
    isDefault: z.boolean().default(false),
    isActive: z.boolean().default(true),
  })
  .strict();
const OutletTill = z.object({ tillId: z.string().uuid().nullable() }).strict();
const ListQuery = z.object({
  status: z.enum(['sending', 'awaiting', 'paid', 'failed', 'unapplied', 'needs_review']).optional(),
  checkId: z.string().uuid().optional(),
  folioId: z.string().uuid().optional(),
});
const Code = z.object({ code: z.string().trim().min(8).max(12) }).strict();
const ReceivedQuery = z.object({ outletCode: z.string().trim().max(40).optional(), hours: z.coerce.number().int().min(1).max(72).optional() });
const Simulate = z.object({ amount: Amount, phone: Phone }).strict();
type B<S extends z.ZodTypeAny> = z.infer<S>;

const KEY_RE = /^[A-Za-z0-9._:-]{8,200}$/;
function key(v: string | undefined): string {
  if (!v || !KEY_RE.test(v)) throw new BadRequestException('Idempotency-Key header is required (8-200 chars of A-Z a-z 0-9 . _ : -)');
  return v;
}

/**
 * M-PESA Express prompts (INT-01). Sending is idempotent on the
 * Idempotency-Key header, kept on the prompt itself rather than in the
 * request-wide transaction, so the call to Safaricom never sits inside it.
 */
@Controller('properties/:propertyCode/mpesa')
@PropertyScoped()
export class MpesaController {
  constructor(
    private readonly mpesa: MpesaService,
    private readonly c2b: MpesaC2bService,
  ) {}

  @Get('status')
  @RequirePermission('property.read')
  status(@CurrentProperty() p: CurrentPropertyT) {
    return this.mpesa.status(p.id);
  }

  @Post('checks/:checkId/prompt')
  @HttpCode(200)
  @RequirePermission('pos.settle')
  promptCheck(
    @CurrentProperty() p: CurrentPropertyT,
    @Param('checkId', ParseUUIDPipe) checkId: string,
    @Headers(IDEMPOTENCY_HEADER) k: string | undefined,
    @Body(new ZodPipe(CheckPrompt)) b: B<typeof CheckPrompt>,
  ) {
    return this.mpesa.promptForCheck(p.id, checkId, b, key(k));
  }

  @Post('folios/:folioId/prompt')
  @HttpCode(200)
  @RequirePermission('payment.take')
  promptFolio(
    @CurrentProperty() p: CurrentPropertyT,
    @Param('folioId', ParseUUIDPipe) folioId: string,
    @Headers(IDEMPOTENCY_HEADER) k: string | undefined,
    @Body(new ZodPipe(FolioPrompt)) b: B<typeof FolioPrompt>,
  ) {
    return this.mpesa.promptForFolio(p.id, folioId, b, key(k));
  }

  @Get('prompts')
  @RequirePermission('payment.confirm')
  list(@CurrentProperty() p: CurrentPropertyT, @Query(new ZodPipe(ListQuery)) f: B<typeof ListQuery>) {
    return this.mpesa.list(p.id, f);
  }

  /** Waiters poll their own prompt, so pos.settle is enough to read one. */
  @Get('prompts/:id')
  @RequirePermission('pos.settle')
  get(@CurrentProperty() p: CurrentPropertyT, @Param('id', ParseUUIDPipe) id: string) {
    return this.mpesa.get(p.id, id);
  }

  @Get('folio-prompts/:id')
  @RequirePermission('payment.take')
  getForFolio(@CurrentProperty() p: CurrentPropertyT, @Param('id', ParseUUIDPipe) id: string) {
    return this.mpesa.get(p.id, id);
  }

  @Post('prompts/:id/recheck')
  @HttpCode(200)
  @RequirePermission('pos.settle')
  recheck(@CurrentProperty() p: CurrentPropertyT, @Param('id', ParseUUIDPipe) id: string) {
    return this.mpesa.recheck(p.id, id);
  }

  @Post('folio-prompts/:id/recheck')
  @HttpCode(200)
  @RequirePermission('payment.take')
  recheckFolio(@CurrentProperty() p: CurrentPropertyT, @Param('id', ParseUUIDPipe) id: string) {
    return this.mpesa.recheck(p.id, id);
  }

  @Get('tills')
  @RequirePermission('payment.confirm')
  tills(@CurrentProperty() p: CurrentPropertyT) {
    return this.mpesa.tills(p.id);
  }

  @Post('tills')
  @HttpCode(200)
  @RequirePermission('payment.configure')
  @Idempotent()
  createTill(@CurrentProperty() p: CurrentPropertyT, @Body(new ZodPipe(TillBody)) b: B<typeof TillBody>) {
    return this.mpesa.saveTill(p.id, null, b);
  }

  @Put('tills/:id')
  @RequirePermission('payment.configure')
  updateTill(@CurrentProperty() p: CurrentPropertyT, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(TillBody)) b: B<typeof TillBody>) {
    return this.mpesa.saveTill(p.id, id, b);
  }

  @Put('outlets/:outletCode/till')
  @RequirePermission('payment.configure')
  setOutletTill(@CurrentProperty() p: CurrentPropertyT, @Param('outletCode') code: string, @Body(new ZodPipe(OutletTill)) b: B<typeof OutletTill>) {
    return this.mpesa.setOutletTill(p.id, code, b.tillId);
  }

  // --- Payments made straight to a till (C2B) ---

  /** Recent direct payments not on any bill yet; this outlet's till first. */
  @Get('received')
  @RequirePermission('pos.settle')
  received(@CurrentProperty() p: CurrentPropertyT, @Query(new ZodPipe(ReceivedQuery)) f: B<typeof ReceivedQuery>) {
    return this.c2b.received(p.id, f);
  }

  /** Has this code come in? Amount, name and time, or where it was already used. */
  @Get('received/:code')
  @RequirePermission('pos.settle')
  lookup(@CurrentProperty() p: CurrentPropertyT, @Param('code') code: string) {
    return this.c2b.lookup(p.id, code);
  }

  @Get('folio-received/:code')
  @RequirePermission('payment.take')
  lookupForFolio(@CurrentProperty() p: CurrentPropertyT, @Param('code') code: string) {
    return this.c2b.lookup(p.id, code);
  }

  /** Applies a received code to a bill; the code itself makes it safe to repeat. */
  @Post('checks/:checkId/claim')
  @HttpCode(200)
  @RequirePermission('pos.settle')
  claimCheck(@CurrentProperty() p: CurrentPropertyT, @Param('checkId', ParseUUIDPipe) checkId: string, @Body(new ZodPipe(Code)) b: B<typeof Code>) {
    return this.c2b.claimForCheck(p.id, checkId, b.code);
  }

  @Post('folios/:folioId/claim')
  @HttpCode(200)
  @RequirePermission('payment.take')
  claimFolio(@CurrentProperty() p: CurrentPropertyT, @Param('folioId', ParseUUIDPipe) folioId: string, @Body(new ZodPipe(Code)) b: B<typeof Code>) {
    return this.c2b.claimForFolio(p.id, folioId, b.code);
  }

  @Post('tills/:id/register')
  @HttpCode(200)
  @RequirePermission('payment.configure')
  registerTill(@CurrentProperty() p: CurrentPropertyT, @Param('id', ParseUUIDPipe) id: string) {
    return this.c2b.register(p.id, id);
  }

  @Post('tills/:id/simulate')
  @HttpCode(200)
  @RequirePermission('payment.configure')
  simulate(@CurrentProperty() p: CurrentPropertyT, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(Simulate)) b: B<typeof Simulate>) {
    return this.c2b.simulate(p.id, id, b);
  }

  @Post('prompts/:id/resolve')
  @HttpCode(200)
  @RequirePermission('payment.confirm')
  resolve(@CurrentProperty() p: CurrentPropertyT, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(Resolve)) b: B<typeof Resolve>) {
    return this.mpesa.resolve(p.id, id, b);
  }
}

/**
 * Safaricom's STK callback. Public, but the path carries a secret token, and
 * nothing is recorded until a status query confirms the payment. Always
 * answers "accepted" to a valid token so Safaricom does not retry.
 */
@Controller('integrations/mpesa')
export class MpesaCallbackController {
  constructor(private readonly mpesa: MpesaService) {}

  @Post('stk-callback/:token')
  @Public()
  @HttpCode(200)
  async callback(@Param('token') token: string, @Body() body: unknown) {
    if (!this.mpesa.tokenMatches(token)) throw new NotFoundException();
    await this.mpesa.callback(body);
    return { ResultCode: 0, ResultDesc: 'Accepted' };
  }
}

/**
 * Safaricom's C2B confirmation and validation for payments made straight to a
 * registered till or paybill. The path avoids the word Safaricom refuses and
 * carries the secret token. Validation always accepts: the money is already
 * the guest's choice, and staff check the code against the bill.
 */
@Controller('integrations/c2b')
export class C2bCallbackController {
  constructor(
    private readonly mpesa: MpesaService,
    private readonly c2b: MpesaC2bService,
  ) {}

  @Post(':token/confirmation')
  @Public()
  @HttpCode(200)
  async confirmation(@Param('token') token: string, @Body() body: unknown) {
    if (!this.mpesa.tokenMatches(token)) throw new NotFoundException();
    await this.c2b.confirmation(body);
    return { ResultCode: 0, ResultDesc: 'Accepted' };
  }

  @Post(':token/validation')
  @Public()
  @HttpCode(200)
  validation(@Param('token') token: string) {
    if (!this.mpesa.tokenMatches(token)) throw new NotFoundException();
    return { ResultCode: '0', ResultDesc: 'Accepted' };
  }
}
