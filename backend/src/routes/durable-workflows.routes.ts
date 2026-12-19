import { Router, Request, Response } from 'express';
import { durableTaskEngine } from '../services/durable/durable-task-engine.service.js';
import { requireAdminAuth, requireStaffOrDoctorAuth } from '../middleware/auth.middleware.js';
import { requireAuthorizedClinicId } from '../middleware/tenant.middleware.js';

const router = Router();

/**
 * GET /api/v1/durable/stats
 * Returns clinic-scoped statistics for durable task execution.
 */
router.get('/stats', requireStaffOrDoctorAuth, (_req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const stats = durableTaskEngine.getEngineStats(clinicId);
    res.status(200).json({ success: true, clinicId, stats });
  } catch (err: any) {
    const status = typeof err?.message === 'string' && err.message.startsWith('TenantContextRequired') ? 403 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/durable/workflows
 * Lists all registered durable workflows and their schedules.
 */
router.get('/workflows', requireStaffOrDoctorAuth, (_req: Request, res: Response) => {
  try {
    const workflows = durableTaskEngine.getWorkflows();
    res.status(200).json({ success: true, count: workflows.length, workflows });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/durable/runs
 * Lists recent workflow execution runs and step watermarks.
 */
router.get('/runs', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const { workflowId, limit = '30' } = req.query;
    const runs = durableTaskEngine.getRuns(
      workflowId ? String(workflowId) : undefined,
      Number(limit) || 30,
      clinicId
    );
    res.status(200).json({ success: true, clinicId, count: runs.length, runs });
  } catch (err: any) {
    const status = typeof err?.message === 'string' && err.message.startsWith('TenantContextRequired') ? 403 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/durable/runs/:runId
 * Returns detailed step execution trace for a single run within the authorized clinic.
 */
router.get('/runs/:runId', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const runId = String(req.params.runId);
    const run = durableTaskEngine.getRunById(runId, clinicId);
    if (!run) {
      return res.status(404).json({ success: false, error: 'RunNotFound', message: `Run ${runId} not found in this clinic.` });
    }
    res.status(200).json({ success: true, run });
  } catch (err: any) {
    const status = typeof err?.message === 'string' && err.message.startsWith('TenantContextRequired') ? 403 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/durable/workflows/:workflowId/trigger
 * Manually triggers a durable workflow run with idempotency guard.
 */
router.post('/workflows/:workflowId/trigger', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const workflowId = String(req.params.workflowId);
    const { payload } = req.body || {};

    const run = await durableTaskEngine.triggerWorkflow(workflowId, 'MANUAL', clinicId, payload);
    res.status(201).json({
      success: true,
      message: `Workflow ${workflowId} queued and started execution.`,
      run,
    });
  } catch (err: any) {
    const status = typeof err?.message === 'string' && err.message.startsWith('TenantContextRequired') ? 403 : 400;
    res.status(status).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/durable/cron/tick
 * Force evaluates scheduled crons.
 */
router.post('/cron/tick', requireAdminAuth, (_req: Request, res: Response) => {
  try {
    durableTaskEngine.evaluateScheduledCrons();
    res.status(200).json({ success: true, message: 'Cron evaluation cycle executed.' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
