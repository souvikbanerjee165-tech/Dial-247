import { Router, Request, Response } from 'express';
import { complianceAuditService } from '../services/compliance/compliance-audit.service.js';
import { requireStaffOrDoctorAuth } from '../middleware/auth.middleware.js';
import { phiAnonymizerService } from '../services/security/phi-anonymizer.service.js';
import { requireAuthorizedClinicId } from '../middleware/tenant.middleware.js';

const router = Router();

/**
 * GET /api/v1/compliance/export-audit-log
 * 1-Click CSV Download of all HIPAA/TCPA Compliance Audit Records
 * Protected: Staff/Doctor auth required
 */
router.get('/export-audit-log', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    complianceAuditService.logEvent({
      clinicId,
      action: 'PHI_EXPORT',
      actorId: req.staff?.staffId || 'staff-sys-01',
      actorRole: 'doctor',
      ipAddress: req.ip || '127.0.0.1',
      details: 'Exported HIPAA/TCPA compliance audit log CSV.',
    });
    const csvData = complianceAuditService.exportAuditLogCsv(clinicId);
    const filename = `hipaa_compliance_audit_log_${new Date().toISOString().split('T')[0]}.csv`;

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.status(200).send(csvData);
  } catch (err: any) {
    if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
      return res.status(403).json({ success: false, error: err.name, message: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/compliance/verify-chain
 * Verifies the cryptographic SHA-256 hash chain of the HIPAA audit log
 */
router.get('/verify-chain', requireStaffOrDoctorAuth, (_req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const verification = complianceAuditService.verifyChainIntegrity(clinicId);
    res.status(200).json({
      success: true,
      integrity: verification,
    });
  } catch (err: any) {
    if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
      return res.status(403).json({ success: false, error: err.name, message: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/compliance/audit-events
 * Lists recent security and compliance events
 * Protected: Staff/Doctor auth required
 */
router.get('/audit-events', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const limit = Number(req.query.limit) || 100;
    const events = complianceAuditService.getEvents(limit, clinicId);

    res.status(200).json({
      success: true,
      count: events.length,
      events,
    });
  } catch (err: any) {
    if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
      return res.status(403).json({ success: false, error: err.name, message: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/compliance/baa-summary
 * Returns dynamic BAA agreement terms personalized for the clinic
 */
router.get('/baa-summary', requireStaffOrDoctorAuth, (_req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const baa = complianceAuditService.getBaaAgreement(undefined, clinicId);
    res.status(200).json({
      success: true,
      baa,
    });
  } catch (err: any) {
    if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
      return res.status(403).json({ success: false, error: err.name, message: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/compliance/phi/tokenize
 * Reversible zero-leak tokenization session (adapted from wrannaman/redactpii-node)
 */
router.post('/phi/tokenize', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const { text, data, knownPatientNames, knownDoctorNames } = req.body;
    const vault = phiAnonymizerService.createVault();

    let tokenizedText: string | undefined;
    let tokenizedData: any | undefined;
    let redactedCount = 0;

    if (text && typeof text === 'string') {
      const textRes = phiAnonymizerService.tokenizeText(text, {
        vault,
        knownPatientNames: knownPatientNames || ['Sophia Martinez'],
        knownDoctorNames: knownDoctorNames || ['Dr. Sarah Jensen, DDS'],
      });
      tokenizedText = textRes.tokenizedText;
      redactedCount += textRes.redactedCount;
    }

    if (data && typeof data === 'object') {
      const objRes = phiAnonymizerService.tokenizeObject(data, {
        vault,
        knownPatientNames: knownPatientNames || ['Sophia Martinez'],
        knownDoctorNames: knownDoctorNames || ['Dr. Sarah Jensen, DDS'],
      });
      tokenizedData = objRes.tokenizedObj;
      redactedCount += objRes.redactedCount;
    }

    res.status(200).json({
      success: true,
      vaultId: vault.vaultId,
      expiresAtIso: vault.expiresAtIso,
      tokenizedText,
      tokenizedData,
      redactedCount,
      entityCounts: vault.entityCounts,
      tokenReplacements: Array.from(vault.forwardMap.entries()).map(([raw, token]) => ({
        token,
        category: token.replace(/[{}_0-9]/g, ''),
        sampleMask: raw.slice(0, 3) + '***',
      })),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/compliance/phi/detokenize
 * Rehydrates tokenized output back to clinical values using the in-memory session vault
 */
router.post('/phi/detokenize', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const { vaultId, text, data } = req.body;
    if (!vaultId) {
      return res.status(400).json({ success: false, error: 'vaultId is required' });
    }

    const vault = phiAnonymizerService.getVault(vaultId);
    if (!vault) {
      return res.status(404).json({ success: false, error: 'Vault expired or not found' });
    }

    let restoredText: string | undefined;
    let restoredData: any | undefined;

    if (text && typeof text === 'string') {
      restoredText = phiAnonymizerService.detokenizeText(text, vault);
    }

    if (data && typeof data === 'object') {
      restoredData = phiAnonymizerService.detokenizeObject(data, vault);
    }

    res.status(200).json({
      success: true,
      vaultId,
      restoredText,
      restoredData,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/compliance/phi/mask
 * Permanent one-way HIPAA Safe Harbor masking
 */
router.post('/phi/mask', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const { text, data, preserveLast4, knownPatientNames } = req.body;

    let maskedText: string | undefined;
    let maskedData: any | undefined;

    if (text && typeof text === 'string') {
      maskedText = phiAnonymizerService.maskText(text, {
        preserveLast4: preserveLast4 !== false,
        knownPatientNames,
      });
    }

    if (data && typeof data === 'object') {
      maskedData = phiAnonymizerService.maskObject(data, {
        preserveLast4: preserveLast4 !== false,
        knownPatientNames,
      });
    }

    res.status(200).json({
      success: true,
      maskedText,
      maskedData,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/compliance/phi/stats
 * Aggregate HIPAA De-Identification metrics
 */
router.get('/phi/stats', requireStaffOrDoctorAuth, (_req: Request, res: Response) => {
  try {
    const metrics = phiAnonymizerService.getMetrics();
    res.status(200).json({
      success: true,
      metrics,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
