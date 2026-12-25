import './instrument';

import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { join } from 'path';
import { ValidationPipe, Logger } from '@nestjs/common';
import helmet from 'helmet';
import { execSync } from 'child_process';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { loggerConfig } from './common/logger/logger.config';

const bootstrapLogger = new Logger('Bootstrap');

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: loggerConfig,
    rawBody: true, // The payment webhook signs the exact bytes it sent.
  });

  // Behind a proxy every visitor has the proxy's address, and they would all share one rate limit.
  app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1));

  // Product pictures only. Designs and invoices live in the same folder and need a signed link.
  app.useStaticAssets(join(process.cwd(), 'public', 'products'), {
    prefix: '/public/products/',
  });

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:', 'https:'],
          connectSrc: ["'self'", 'https:'],
          fontSrc: ["'self'", 'https:', 'data:'],
          objectSrc: ["'none'"],
          mediaSrc: ["'self'"],
          frameSrc: ["'none'"],
        },
      },
      crossOriginEmbedderPolicy: false,
    }),
  );

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  app.useGlobalFilters(new GlobalExceptionFilter());

  const isProd = process.env.NODE_ENV === 'production';
  const allowedOriginsEnv = process.env.ALLOWED_ORIGINS;
  const localDevOrigins = [
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:5174',
    'http://127.0.0.1:5174',
  ];

  const allowedOrigins = allowedOriginsEnv
    ? allowedOriginsEnv.split(',').map((o) => o.trim())
    : localDevOrigins;

  const isOriginAllowed = (origin: string): boolean => {
    if (allowedOrigins.includes(origin)) return true;
    if (!isProd && localDevOrigins.includes(origin)) return true;
    // Allow mkprinting.my.id and all its subdomains
    if (
      /^https?:\/\/(?:[a-zA-Z0-9-]+\.)*mkprinting\.my\.id(?::\d+)?$/.test(
        origin,
      )
    ) {
      return true;
    }
    // Allow Heroku web app domains
    if (
      /^https?:\/\/mkprinting-web-[a-zA-Z0-9-]+\.herokuapp\.com$/.test(origin)
    ) {
      return true;
    }
    return false;
  };

  app.enableCors({
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      if (!origin) {
        callback(null, true);
      } else if (isOriginAllowed(origin)) {
        callback(null, true);
      } else {
        bootstrapLogger.error(`CORS blocked origin: ${origin}`);
        callback(new Error('Not allowed by CORS'));
      }
    },
    credentials: true,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    allowedHeaders:
      'Content-Type, Accept, Authorization, Idempotency-Key, X-Correlation-Id',
  });

  app.enableShutdownHooks();

  const port = process.env.PORT ?? 3000;
  await app.listen(port, '0.0.0.0');

  bootstrapLogger.log(
    `🚀 Server running on port ${port} (PID: ${process.pid})`,
  );
  bootstrapLogger.log(`NODE_ENV=${process.env.NODE_ENV || 'development'}`);
}
bootstrap();
