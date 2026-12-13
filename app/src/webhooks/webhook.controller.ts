import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Post,
  Put,
  Res,
} from '@nestjs/common';
import { IsUrl, MaxLength } from 'class-validator';
import type { Response } from 'express';

import { ClientId } from '../auth/client-id.decorator';
import {
  deleteSubscription,
  getSubscription,
  newWebhookSecret,
  rotate,
  saveSubscription,
} from './subscriptions';

const URL_MESSAGE =
  'url debe ser una URL http o https de como mucho 2048 caracteres';

/** PUT /webhook: a dónde mandar los avisos. */
class WebhookBody {
  // ponytail: solo el formato. En AWS real haría falta exigir https y rechazar direcciones
  // internas (SSRF: que alguien nos haga llamar a una IP de dentro)
  @IsUrl(
    {
      protocols: ['http', 'https'],
      require_protocol: true,
      require_tld: false,
    },
    { message: URL_MESSAGE },
  )
  @MaxLength(2048, { message: URL_MESSAGE })
  url!: string;
}

/**
 * El webhook de la empresa que llama: todo sale del clientId que puso el Guard, nunca de la
 * petición, así que una empresa no puede ver ni tocar el de otra.
 */
@Controller('webhook')
export class WebhookController {
  /** La primera vez crea la suscripción y da el secreto (201), solo esa vez; luego cambia la URL. */
  @Put()
  async put(
    @ClientId() clientId: string,
    @Body() { url }: WebhookBody,
    @Res({ passthrough: true }) response: Response,
  ) {
    const existing = await getSubscription(clientId);
    if (existing) {
      await saveSubscription(clientId, { ...existing, url });
      return { url };
    }
    const secret = newWebhookSecret();
    await saveSubscription(clientId, { url, secrets: [{ value: secret }] });
    response.status(201);
    return { url, secret };
  }

  /** La URL, nunca el secreto. */
  @Get()
  async get(@ClientId() clientId: string) {
    const subscription = await getSubscription(clientId);
    if (!subscription) throw new NotFoundException('No tienes webhook');
    return { url: subscription.url };
  }

  @Delete()
  @HttpCode(204)
  async remove(@ClientId() clientId: string) {
    await deleteSubscription(clientId);
  }

  /** Rota el secreto: el nuevo sale solo en esta respuesta; el anterior firma 24 horas más. */
  @Post('secret')
  async rotateSecret(@ClientId() clientId: string) {
    const subscription = await getSubscription(clientId);
    if (!subscription) throw new NotFoundException('No tienes webhook');
    const rotated = rotate(subscription, new Date());
    await saveSubscription(clientId, rotated.subscription);
    return { secret: rotated.secret };
  }
}
