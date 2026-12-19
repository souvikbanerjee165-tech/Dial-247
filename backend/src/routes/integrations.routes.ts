import { Router, Request, Response } from 'express';
import { requireStaffOrDoctorAuth } from '../middleware/auth.middleware.js';
import { requireAuthorizedClinicId } from '../middleware/tenant.middleware.js';
import { CrmProviderId, ctiStoreService } from '../services/cti/cti-store.service.js';
import { crmConnectorsService } from '../services/integrations/crm-connectors.service.js';

const router = Router();
router.use(requireStaffOrDoctorAuth);

const VALID_PROVIDERS = new Set<CrmProviderId>([
  'zoho',
  'leadsquared',
  'salesforce',
  'hubspot',
  'google_sheets',
  'webhook',
]);

function parseProvider(raw: string): CrmProviderId | null {
  return VALID_PROVIDERS.has(raw as CrmProviderId) ? (raw as CrmProviderId) : null;
}

function resolveTenantOrReject(res: Response): string | null {
  try {
    return requireAuthorizedClinicId();
  } catch {
    res.status(403).json({
      success: false,
      error: 'TenantContextRequired',
      message: 'Authorized tenant context (X-Clinic-Id or staff session locationId) is required.',
    });
    return null;
  }
}

/**
 * GET /api/v1/integrations
 * Lists all CRM integrations (with secrets masked)
 */
router.get('/', (_req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(res);
  if (!tenantId) return;
  const items = ctiStoreService
    .listIntegrations(tenantId)
    .map((item) => crmConnectorsService.sanitizeIntegration(item));
  res.json({ success: true, integrations: items });
});

/**
 * PUT /api/v1/integrations/:provider
 * Saves CRM connector settings for the tenant
 */
router.put('/:provider', async (req: Request, res: Response) => {
  const provider = parseProvider(String(req.params.provider));
  if (!provider) {
    return res.status(400).json({ success: false, message: 'Unsupported CRM provider.' });
  }

  const tenantId = resolveTenantOrReject(res);
  if (!tenantId) return;
  const { enabled, config } = req.body || {};
  const saved = await ctiStoreService.saveIntegration(tenantId, provider, {
    enabled: typeof enabled === 'boolean' ? enabled : undefined,
    config: config && typeof config === 'object' ? config : undefined,
  });

  return res.json({
    success: true,
    integration: crmConnectorsService.sanitizeIntegration(saved),
  });
});

/**
 * POST /api/v1/integrations/:provider/test
 * Fires a test call-log sync to the specified CRM connector
 */
router.post('/:provider/test', async (req: Request, res: Response) => {
  const provider = parseProvider(String(req.params.provider));
  if (!provider) {
    return res.status(400).json({ success: false, message: 'Unsupported CRM provider.' });
  }

  const tenantId = resolveTenantOrReject(res);
  if (!tenantId) return;
  const result = await crmConnectorsService.testConnector(tenantId, provider);
  return res.json({ success: result.success, result });
});

/**
 * GET /api/v1/integrations/zoho/oauth/url
 */
router.get('/zoho/oauth/url', (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(res);
  if (!tenantId) return;
  const redirectUri = String(req.query.redirectUri || 'http://localhost:5173/oauth/zoho/callback');
  const out = crmConnectorsService.buildZohoOAuthAuthorizeUrl(tenantId, redirectUri);
  if (out.error) return res.status(400).json({ success: false, message: out.error });
  res.json({ success: true, url: out.url });
});

/**
 * POST /api/v1/integrations/zoho/oauth/callback
 */
router.post('/zoho/oauth/callback', async (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(res);
  if (!tenantId) return;
  const code = String(req.body?.code || '').trim();
  const redirectUri = String(req.body?.redirectUri || 'http://localhost:5173/oauth/zoho/callback');
  if (!code) return res.status(400).json({ success: false, message: 'OAuth code is required.' });
  const result = await crmConnectorsService.exchangeZohoOAuthCode(tenantId, code, redirectUri);
  res.status(result.success ? 200 : 400).json(result);
});

/**
 * POST /api/v1/integrations/lookup
 * Pre-call CRM context lookup for AI personalization & screen pops.
 */
router.post('/lookup', async (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(res);
  if (!tenantId) return;
  const phone = String(req.body?.phone || '').trim();
  if (!phone) return res.status(400).json({ success: false, message: 'phone is required.' });
  const context = await crmConnectorsService.lookupContactBeforeCall(tenantId, phone);
  res.json({ success: true, context });
});

export default router;
