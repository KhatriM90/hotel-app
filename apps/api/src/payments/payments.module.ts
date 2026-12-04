import { Module } from '@nestjs/common';
import { FrontOfficeModule } from '../frontoffice/frontoffice.module';
import { PosModule } from '../pos/pos.module';
import { MpesaC2bService } from './c2b.service';
import { C2bCallbackController, MpesaCallbackController, MpesaController } from './mpesa.controller';
import { MpesaService } from './mpesa.service';

/** Payment providers (INT-01): M-PESA Express through Safaricom Daraja. */
@Module({
  imports: [FrontOfficeModule, PosModule],
  controllers: [MpesaController, MpesaCallbackController, C2bCallbackController],
  providers: [MpesaService, MpesaC2bService],
  exports: [MpesaService],
})
export class PaymentsModule {}
