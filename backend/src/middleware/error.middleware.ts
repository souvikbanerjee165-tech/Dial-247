import { Request, Response, NextFunction } from 'express';
import { config } from '../config/env.js';
import { SafeLogger } from '../utils/safe-logger.js';

export class AppError extends Error {
  public statusCode: number;
  public isOperational: boolean;
  public errorCode: string;

  constructor(message: string, statusCode: number = 500, errorCode: string = 'InternalError') {
    super(message);
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }
}

export const errorHandler = (
  err: Error | AppError,
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  const statusCode = (err as AppError).statusCode || 500;
  const errorCode = (err as AppError).errorCode || 'InternalServerError';
  const sanitizedUrl = SafeLogger.sanitizeUrl(req.originalUrl);
  const sanitizedMessage = SafeLogger.sanitizeText(err.message);
  const sanitizedStack = err.stack ? SafeLogger.sanitizeText(err.stack) : undefined;

  // Log error with request method, sanitized URL, and Safe-Harbor scrubbed message
  console.error(`❌ [${req.method}] ${sanitizedUrl} - Error:`, sanitizedMessage);

  res.status(statusCode).json({
    success: false,
    error: {
      code: errorCode,
      message: sanitizedMessage || 'An unexpected error occurred.',
      ...(config.nodeEnv === 'development' && { stack: sanitizedStack }),
    },
  });
};
