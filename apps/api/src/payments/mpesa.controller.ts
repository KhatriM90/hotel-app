import { BadRequestException, Body, Controller, Get, Headers, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { CurrentProperty, PropertyScoped, Public, RequirePermission } from '../auth/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { Amount, CurrentPropertyT } from '../frontoffice/common';
import { IDEMPOTENCY_HEADER, Idempotent } from '../idempotency/idempotency';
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
  constructor(private readonly mpesa: MpesaService) {}

  @Get('status')
  @RequirePermission('property.read')
  status() {
    return this.mpesa.status();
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
