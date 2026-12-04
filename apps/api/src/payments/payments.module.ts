import { Module } from '@nestjs/common';
import { FrontOfficeModule } from '../frontoffice/frontoffice.module';
import { PosModule } from '../pos/pos.module';
import { MpesaCallbackController, MpesaController } from './mpesa.controller';
import { MpesaService } from './mpesa.service';

/** Payment providers (INT-01): M-PESA Express through Safaricom Daraja. */
@Module({
  imports: [FrontOfficeModule, PosModule],
  controllers: [MpesaController, MpesaCallbackController],
  providers: [MpesaService],
  exports: [MpesaService],
})
export class PaymentsModule {}
