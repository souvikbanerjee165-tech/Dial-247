import express, { Express, Request, Response } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import { config } from './config/env.js';
import { errorHandler } from './middleware/error.middleware.js';
import { SafeLogger } from './utils/safe-logger.js';
import { 
  globalRateLimiter, 
  chatRateLimiter, 
  validateWhatsAppSignature 
} from './middleware/security.middleware.js';
import { resolveTenantMiddleware } from './middleware/tenant.middleware.js';
import healthRoutes from './routes/health.routes.js';
import aiRoutes from './routes/ai.routes.js';
import knowledgeRoutes from './routes/knowledge.routes.js';
import calendarRoutes from './routes/calendar.routes.js';
import crmRoutes from './routes/crm.routes.js';
import webhookRoutes from './routes/webhook.routes.js';
import trainingRoutes from './routes/training.routes.js';
import revenueRoutes from './routes/revenue.routes.js';
import staffAuthRoutes from './routes/staff-auth.routes.js';
import voiceRoutes from './routes/voice.routes.js';
import onboardingRoutes from './routes/onboarding.routes.js';
import auditRoutes from './routes/audit.routes.js';
import smsRoutes from './routes/sms.routes.js';
import { followupRouter } from './routes/followup.routes.js';
import billingRoutes from './routes/billing.routes.js';
import complianceRoutes from './routes/compliance.routes.js';
import durableWorkflowRoutes from './routes/durable-workflows.routes.js';
import ctiRoutes from './routes/cti.routes.js';
import integrationsRoutes from './routes/integrations.routes.js';
import indiaBillingRoutes from './routes/india-billing.routes.js';

export const createApp = (): Express => {
  const app = express();

  // Trust reverse proxy (Caddy / Cloud Load Balancer) for secure client IP detection & rate limiting
  app.set('trust proxy', 1);

  // 1. Core Security & Performance Middleware
  app.use(helmet({
    contentSecurityPolicy: config.nodeEnv === 'production' ? undefined : false,
    crossOriginEmbedderPolicy: false,
  }));
  app.use(compression());
  
  // 2. CORS Policy
  app.use(cors({
    origin: (origin, callback) => {
      if (!origin || config.cors.allowedOrigins.includes(origin) || config.nodeEnv === 'development') {
        callback(null, true);
      } else {
        callback(new Error(`Origin ${origin} not allowed by CORS`));
      }
    },
    credentials: true,
  }));

  // Note: Unauthenticated static serving of /recordings has been removed for HIPAA compliance.
  // Recordings are accessible only via authenticated /api/v1/voice/recordings/audio/:filename route.

  // 3. Body Parsers with Raw Body preservation for HMAC / Ed25519 signature verification
  const captureRawBody = (req: any, _res: Response, buf: Buffer) => {
    req.rawBody = buf;
  };
  app.use(express.json({
    verify: captureRawBody,
    limit: '10mb',
  }));
  app.use(express.urlencoded({
    extended: true,
    verify: captureRawBody,
    limit: '10mb',
  }));

  // 3b. Request-Scoped Multi-Tenant Context Resolution
  app.use(resolveTenantMiddleware);

  // 4. Global Rate Limiter
  app.use('/api/', globalRateLimiter);

  // 5. API Routes
  app.use('/health', healthRoutes);
  app.use('/api/v1/chat', chatRateLimiter, aiRoutes);
  app.use('/api/v1/training', trainingRoutes);
  app.use('/api/v1/revenue', revenueRoutes);
  app.use('/api/v1/auth', staffAuthRoutes);
  app.use('/api/v1/voice', voiceRoutes);
  app.use('/api/v1/onboarding', onboardingRoutes);
  app.use('/api/v1/audit', auditRoutes);
  app.use('/api/v1/followup', followupRouter);
  app.use('/api/v1/sms', smsRoutes);
  app.use('/api/v1/billing', billingRoutes);
  app.use('/api/v1/compliance', complianceRoutes);
  app.use('/api/v1/durable', durableWorkflowRoutes);
  app.use('/api/v1/cti', ctiRoutes);
  app.use('/api/v1/integrations', integrationsRoutes);
  app.use('/api/v1/india-billing', indiaBillingRoutes);
  app.use('/api/v1/knowledge', knowledgeRoutes);
  app.use('/api/v1/calendar', calendarRoutes);
  app.use('/api/v1/crm', crmRoutes);
  app.use('/api/v1/webhook', validateWhatsAppSignature, webhookRoutes);
  app.use('/api/v1/whatsapp/webhook', validateWhatsAppSignature, webhookRoutes);

  // 6. Production Frontend Static Assets (Vite build in ../client/dist)
  const clientDistPath = path.resolve(process.cwd(), '..', 'client', 'dist');
  if (fs.existsSync(clientDistPath)) {
    app.use(
      express.static(clientDistPath, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      })
    );
    app.get('*', (req: Request, res: Response, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/health')) {
        return next();
      }
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.sendFile(path.join(clientDistPath, 'index.html'));
    });
  }

  // 7. 404 Handler
  app.use((req: Request, res: Response) => {
    const safeUrl = SafeLogger.sanitizeUrl(req.originalUrl);
    res.status(404).json({
      success: false,
      error: {
        code: 'NotFound',
        message: `Endpoint ${req.method} ${safeUrl} does not exist.`,
      },
    });
  });

  // 7. Global Error Handler
  app.use(errorHandler);

  return app;
};
