import { Router, Request, Response } from 'express';
import { requireStaffOrDoctorAuth } from '../middleware/auth.middleware.js';
import { requireAuthorizedClinicId } from '../middleware/tenant.middleware.js';
import { indiaBillingService } from '../services/billing/india-billing.service.js';

const router = Router();
router.use(requireStaffOrDoctorAuth);

function resolveTenant(res: Response): string | null {
  try {
    return requireAuthorizedClinicId();
  } catch {
    res.status(403).json({
      success: false,
      error: 'TenantContextRequired',
      message: 'Authorized tenant context is required.',
    });
    return null;
  }
}

router.get('/plans', (_req: Request, res: Response) => {
  res.json({ success: true, currency: 'INR', gstRatePct: 18, plans: indiaBillingService.listPlans() });
});

router.get('/usage', async (req: Request, res: Response) => {
  const tenantId = resolveTenant(res);
  if (!tenantId) return;
  const estimate = await indiaBillingService.getCurrentUsageAndEstimate(tenantId);
  const invoices = indiaBillingService.listInvoices(tenantId);
  res.json({ success: true, estimate, invoices });
});

router.put('/profile', (req: Request, res: Response) => {
  const tenantId = resolveTenant(res);
  if (!tenantId) return;
  const profile = indiaBillingService.saveProfile(tenantId, req.body || {});
  res.json({ success: true, profile });
});

router.post('/orders', async (_req: Request, res: Response) => {
  const tenantId = resolveTenant(res);
  if (!tenantId) return;
  const invoice = await indiaBillingService.createRazorpayOrderInvoice(tenantId);
  res.status(201).json({ success: true, invoice });
});

router.post('/verify', (req: Request, res: Response) => {
  const tenantId = resolveTenant(res);
  if (!tenantId) return;
  const { orderId, paymentId, signature } = req.body || {};
  const result = indiaBillingService.markInvoicePaid(
    tenantId,
    String(orderId || ''),
    String(paymentId || ''),
    String(signature || '')
  );
  if (!result.ok) return res.status(400).json({ success: false, error: result.error });
  res.json({ success: true, invoice: result.invoice });
});

export default router;
