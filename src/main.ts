import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configuredApiKey, isProduction, productionApiKeyProblem } from './common/api-key.guard';
import { resolveAllowedOrigins } from './common/cors.config';
import { applySecurityHeaders } from './common/security-headers';
import { GLOBAL_VALIDATION_PIPE_OPTIONS } from './common/validation.config';

async function bootstrap() {
  const logger = new Logger('BtcTerminal');
  const app = await NestFactory.create(AppModule);

  const keyProblem = productionApiKeyProblem();
  if (keyProblem) {
    logger.error(`Refusing to start in production: ${keyProblem}. Set API_KEY (e.g. openssl rand -hex 32).`);
    await app.close();
    process.exit(1);
  }
  if (!isProduction() && !configuredApiKey()) {
    logger.warn('API_KEY is not set — API is open to any local caller (development mode only).');
  }

  const port = Number(process.env.PORT ?? 3006);
  applySecurityHeaders(app); // reviews#81: CSP script-src 'self' (+ nosniff, no framing)
  app.setGlobalPrefix('api');
  app.enableCors({
    origin: resolveAllowedOrigins(),
    credentials: true,
  });
  app.useGlobalPipes(new ValidationPipe(GLOBAL_VALIDATION_PIPE_OPTIONS));
  app.enableShutdownHooks();

  await app.listen(port);
  logger.log(`BTC Quant Terminal running on http://localhost:${port}`);
}

void bootstrap();
