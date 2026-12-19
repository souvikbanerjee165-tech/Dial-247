import { Router, Request, Response } from 'express';
import { complianceAuditService } from '../services/compliance/compliance-audit.service.js';
import { clinicProfileService } from '../services/config/clinic-profile.service.js';
import { isVertexOrGeminiConfigured } from '../services/ai/vertex-gemini.client.js';

const router = Router();

router.get('/', (_req: Request, res: Response) => {
  const mem = process.memoryUsage();
  res.status(200).json({
    status: 'ok',
    service: 'dental-ai-receptionist-core',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    memoryMb: {
      rss: Math.round(mem.rss / 1024 / 1024),
      heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
    },
  });
});

/**
 * GET /health/deep
 * Deep subsystem readiness probe for production monitoring & uptime pings
 */
router.get('/deep', async (_req: Request, res: Response) => {
  const startT = performance.now();
  const checks: Record<string, any> = {};

  // 1. Audit Chain Integrity
  try {
    const chain = complianceAuditService.verifyChainIntegrity();
    checks.auditChain = { status: chain.valid ? 'healthy' : 'degraded', ...chain };
  } catch (err: any) {
    checks.auditChain = { status: 'unhealthy', error: err.message };
  }

  // 2. Multi-Tenant Clinic Registry
  try {
    const clinics = clinicProfileService.listClinics();
    const active = clinicProfileService.getConfig();
    checks.clinicRegistry = {
      status: clinics.length > 0 ? 'healthy' : 'empty',
      totalTenants: clinics.length,
      activeClinicId: active.clinicId,
    };
  } catch (err: any) {
    checks.clinicRegistry = { status: 'unhealthy', error: err.message };
  }

  // 3. Google Gemini Live Native Audio Engine (Vertex AI)
  try {
    const geminiConfigured = isVertexOrGeminiConfigured();
    checks.geminiLiveVoice = {
      status: geminiConfigured ? 'healthy' : 'degraded',
      engine: 'Google Gemini Live Native Audio (Vertex AI)',
      model: 'gemini-live-2.5-flash-native-audio',
    };
  } catch (err: any) {
    checks.geminiLiveVoice = { status: 'degraded', error: err.message };
  }

  const allHealthy = checks.auditChain?.status === 'healthy' && checks.clinicRegistry?.status === 'healthy';
  const statusCode = allHealthy ? 200 : 503;

  res.status(statusCode).json({
    status: allHealthy ? 'healthy' : 'degraded',
    timestamp: new Date().toISOString(),
    latencyMs: Math.round(performance.now() - startT),
    checks,
  });
});

export default router;
