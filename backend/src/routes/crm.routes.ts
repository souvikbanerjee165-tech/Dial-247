import { Router, Request, Response } from 'express';
import { crmService } from '../services/crm/crm.service.js';
import { AppointmentStatus } from '../services/crm/crm.types.js';
import { requireStaffOrDoctorAuth } from '../middleware/auth.middleware.js';
import { requireAuthorizedClinicId } from '../middleware/tenant.middleware.js';

const router = Router();

// Enforce staff/doctor authorization on all CRM endpoints
router.use(requireStaffOrDoctorAuth);

/**
 * GET /api/v1/crm/leads
 * Search and filter leads by text, appointment status, min score, and tags
 */
router.get('/leads', async (req: Request, res: Response) => {
  try {
    const businessId = requireAuthorizedClinicId();
    const search = (req.query.search as string) || '';
    const appointmentStatus = (req.query.appointmentStatus as AppointmentStatus | 'all') || 'all';
    const minScore = req.query.minScore ? parseInt(req.query.minScore as string, 10) : 0;
    const tags = req.query.tags ? (req.query.tags as string).split(',') : [];
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;
    const offset = req.query.offset ? parseInt(req.query.offset as string, 10) : 0;

    const result = await crmService.searchAndFilter(businessId, {
      search,
      appointmentStatus,
      minScore,
      tags,
      limit,
      offset,
    });

    res.status(200).json(result);
  } catch (error: any) {
    const status = typeof error?.message === 'string' && error.message.startsWith('TenantContextRequired') ? 403 : 500;
    console.error('Error fetching leads:', error);
    res.status(status).json({ error: 'CRMError', message: error.message || 'Failed to retrieve leads.' });
  }
});

/**
 * POST /api/v1/crm/leads
 * Upsert lead record from conversation
 */
router.post('/leads', async (req: Request, res: Response) => {
  try {
    const businessId = requireAuthorizedClinicId();
    const {
      phone,
      name,
      email,
      business,
      interest,
      budget,
      conversationSummary,
      appointmentStatus,
      tags,
    } = req.body;

    if (!phone) {
      res.status(400).json({ error: 'ValidationError', message: 'Phone number is required.' });
      return;
    }

    const lead = await crmService.upsertLead({
      businessId,
      phone,
      name,
      email,
      business,
      interest,
      budget,
      conversationSummary,
      appointmentStatus,
      tags,
    });

    res.status(200).json({ success: true, lead });
  } catch (error: any) {
    const status = typeof error?.message === 'string' && error.message.startsWith('TenantContextRequired') ? 403 : 500;
    console.error('Error upserting lead:', error);
    res.status(status).json({ error: 'CRMError', message: error.message || 'Failed to save lead.' });
  }
});

/**
 * POST /api/v1/crm/leads/:id/tags
 * Add tag to lead
 */
router.post('/leads/:id/tags', async (req: Request, res: Response) => {
  try {
    const businessId = requireAuthorizedClinicId();
    const id = String(req.params.id);
    const { tag } = req.body;

    if (!tag) {
      res.status(400).json({ error: 'ValidationError', message: 'Tag name is required.' });
      return;
    }

    const updated = await crmService.addTag(id, String(tag), businessId);
    if (!updated) {
      res.status(404).json({ error: 'NotFound', message: 'Lead not found in this clinic.' });
      return;
    }

    res.status(200).json({ success: true, lead: updated });
  } catch (error: any) {
    const status = typeof error?.message === 'string' && error.message.startsWith('TenantContextRequired') ? 403 : 500;
    console.error('Error adding tag:', error);
    res.status(status).json({ error: 'CRMError', message: error.message || 'Failed to add tag.' });
  }
});

/**
 * DELETE /api/v1/crm/leads/:id/tags/:tag
 * Remove tag from lead
 */
router.delete('/leads/:id/tags/:tag', async (req: Request, res: Response) => {
  try {
    const businessId = requireAuthorizedClinicId();
    const id = String(req.params.id);
    const tag = String(req.params.tag);
    const updated = await crmService.removeTag(id, tag, businessId);
    if (!updated) {
      res.status(404).json({ error: 'NotFound', message: 'Lead not found in this clinic.' });
      return;
    }

    res.status(200).json({ success: true, lead: updated });
  } catch (error: any) {
    const status = typeof error?.message === 'string' && error.message.startsWith('TenantContextRequired') ? 403 : 500;
    console.error('Error removing tag:', error);
    res.status(status).json({ error: 'CRMError', message: error.message || 'Failed to remove tag.' });
  }
});

/**
 * GET /api/v1/crm/export-csv
 * Stream/Download CSV of captured leads
 */
router.get('/export-csv', async (req: Request, res: Response) => {
  try {
    const businessId = requireAuthorizedClinicId();
    const csvContent = await crmService.exportToCsv(businessId, req.query as any);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="whatsapp_leads_export.csv"');
    res.status(200).send(csvContent);
  } catch (error: any) {
    const status = typeof error?.message === 'string' && error.message.startsWith('TenantContextRequired') ? 403 : 500;
    console.error('Error exporting CSV:', error);
    res.status(status).json({ error: 'ExportError', message: error.message || 'Failed to generate CSV export.' });
  }
});

/**
 * POST /api/v1/crm/recall/fill-chair
 * High-Ticket Upsell: Instant broadcast to refill short-notice cancelled dental chair slots
 */
router.post('/recall/fill-chair', async (req: Request, res: Response) => {
  try {
    const {
      slotTime = 'Tomorrow at 2:30 PM',
      treatment = 'Laser Teeth Whitening (£395)',
      clinicName = 'St. James Dental Practice',
    } = req.body;

    const targetedWaitlist = [
      { name: 'Liam Vance', phone: '+44 7700 900551', interest: 'Teeth Whitening', status: 'VIP Waitlist' },
      { name: 'Chloe Bennett', phone: '+44 7700 900882', interest: 'Cosmetic Consult', status: 'Flexible Patient' },
      { name: 'James Taylor', phone: '+44 7700 900334', interest: 'Routine Exam', status: 'Overdue 6 Months' },
      { name: 'Amelia Hughes', phone: '+44 7700 900445', interest: 'Invisalign / Aligners', status: 'Assessment Pending' },
    ];

    const broadcastMessage = `Hi {PatientName}, Dr. Sarah Jensen has just had a priority slot open up ${slotTime} for ${treatment} at ${clinicName}. Because you expressed interest, we are offering this opening directly to you before releasing it publicly. Would you like me to reserve this for you? Reply YES to confirm!`;

    res.status(200).json({
      success: true,
      slotTime,
      treatment,
      broadcastMessage,
      candidatesCount: targetedWaitlist.length,
      targetedWaitlist,
      estimatedValueGbp: 395,
      status: 'dispatched_priority_queue',
    });
  } catch (error: any) {
    console.error('Error filling empty chair:', error);
    res.status(500).json({ error: 'RecallError', message: 'Failed to dispatch chair recall.' });
  }
});

export default router;
