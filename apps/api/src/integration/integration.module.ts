import { Module } from '@nestjs/common';
import { SapIntegrationController, WorkerController } from './integration.controller';
import { OutboxService } from './outbox.service';
import { SapMenuService } from './sap-menu.service';

@Module({
  controllers: [WorkerController, SapIntegrationController],
  providers: [OutboxService, SapMenuService],
  exports: [OutboxService],
})
export class IntegrationModule {}
