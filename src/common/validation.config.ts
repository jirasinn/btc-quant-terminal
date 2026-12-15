import { ValidationPipeOptions } from '@nestjs/common';

/**
 * Options of the global ValidationPipe (main.ts). Kept in one place so the DTO bound tests run
 * against exactly the production configuration. reviews#77
 */
export const GLOBAL_VALIDATION_PIPE_OPTIONS: ValidationPipeOptions = {
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
};
