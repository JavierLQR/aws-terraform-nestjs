import { Module } from '@nestjs/common';

import { ImportsController } from './imports/imports.controller';
import { ImportsService } from './imports/imports.service';
import { WebhookController } from './webhooks/webhook.controller';

@Module({
  controllers: [ImportsController, WebhookController],
  providers: [ImportsService],
})
export class AppModule {}
