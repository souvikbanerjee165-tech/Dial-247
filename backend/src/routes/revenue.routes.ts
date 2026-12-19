import { Router, Request, Response } from 'express';
import { MissedRevenueRadarService } from '../services/revenue/radar.service.js';
import { benefitRecoveryService } from '../services/revenue/benefit-recovery.service.js';
import { dormantReactivationService } from '../services/revenue/dormant-reactivation.service.js';
import { requireStaffOrDoctorAuth } from '../middleware/auth.middleware.js';

const router = Router();

// Protect revenue pipeline & VIP dispatch operations
router.use(requireStaffOrDoctorAuth);

// GET /api/v1/revenue/pipeline
router.get('/pipeline', async (req: Request, res: Response) => {
  try {
    const businessId = req.query.businessId as string | undefined;
    const items = await MissedRevenueRadarService.getPipeline(businessId);
    res.json({ success: true, count: items.length, items });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/v1/revenue/dispatch-vip
router.post('/dispatch-vip', async (req: Request, res: Response) => {
  try {
    const { radarId, offerDiscount } = req.body;
    if (!radarId) {
      return res.status(400).json({ success: false, message: 'radarId is required.' });
    }
    const result = await MissedRevenueRadarService.dispatchVIPOffer(radarId, offerDiscount);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== INSURANCE BENEFIT RECOVERY ENDPOINTS ====================

// GET /api/v1/revenue/benefit-recovery/candidates
router.get('/benefit-recovery/candidates', (req: Request, res: Response) => {
  try {
    const status = req.query.status as string | undefined;
    const candidates = benefitRecoveryService.getCandidates(status);
    const metrics = benefitRecoveryService.getMetrics();
    res.json({ success: true, candidates, metrics });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/v1/revenue/benefit-recovery/scan
router.post('/benefit-recovery/scan', (req: Request, res: Response) => {
  try {
    const result = benefitRecoveryService.scanPracticeLedger();
    const metrics = benefitRecoveryService.getMetrics();
    res.json({ success: true, ...result, metrics });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/v1/revenue/benefit-recovery/dispatch
router.post('/benefit-recovery/dispatch', (req: Request, res: Response) => {
  try {
    const { candidateIds, channel, customTemplate } = req.body;
    if (!candidateIds || !Array.isArray(candidateIds) || candidateIds.length === 0) {
      return res.status(400).json({ success: false, message: 'candidateIds array is required.' });
    }
    const result = benefitRecoveryService.dispatchCampaign(candidateIds, channel, customTemplate);
    const metrics = benefitRecoveryService.getMetrics();
    res.json({ ...result, metrics });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/v1/revenue/benefit-recovery/simulate-action
router.post('/benefit-recovery/simulate-action', (req: Request, res: Response) => {
  try {
    const { candidateId, action } = req.body;
    if (!candidateId || !action) {
      return res.status(400).json({ success: false, message: 'candidateId and action are required.' });
    }
    const result = benefitRecoveryService.simulatePatientAction(candidateId, action);
    const metrics = benefitRecoveryService.getMetrics();
    res.json({ ...result, metrics });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/v1/revenue/benefit-recovery/outbound-call
router.post('/benefit-recovery/outbound-call', (req: Request, res: Response) => {
  try {
    const { candidateId, callType, simulationMode } = req.body;
    if (!candidateId) {
      return res.status(400).json({ success: false, message: 'candidateId is required.' });
    }
    const result = benefitRecoveryService.dispatchOutboundVoiceCall(
      candidateId,
      callType || 'benefit_recall',
      simulationMode
    );
    const metrics = benefitRecoveryService.getMetrics();
    res.json({ ...result, metrics });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/v1/revenue/benefit-recovery/batch-voice-calls
router.post('/benefit-recovery/batch-voice-calls', (req: Request, res: Response) => {
  try {
    const { candidateIds, callType } = req.body;
    if (!candidateIds || !Array.isArray(candidateIds) || candidateIds.length === 0) {
      return res.status(400).json({ success: false, message: 'candidateIds array is required.' });
    }
    const result = benefitRecoveryService.dispatchBatchOutboundVoiceCalls(
      candidateIds,
      callType || 'benefit_recall'
    );
    const metrics = benefitRecoveryService.getMetrics();
    res.json({ ...result, metrics });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/v1/revenue/benefit-recovery/call-outcome
router.post('/benefit-recovery/call-outcome', (req: Request, res: Response) => {
  try {
    const { candidateId, outcome, transcriptSnippet, durationSeconds, bookedSlot } = req.body;
    if (!candidateId || !outcome) {
      return res.status(400).json({ success: false, message: 'candidateId and outcome are required.' });
    }
    const result = benefitRecoveryService.updateCallOutcome(
      candidateId,
      outcome,
      transcriptSnippet,
      durationSeconds,
      bookedSlot
    );
    const metrics = benefitRecoveryService.getMetrics();
    res.json({ ...result, metrics });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/v1/revenue/benefit-recovery/post-op-candidates
router.get('/benefit-recovery/post-op-candidates', (_req: Request, res: Response) => {
  try {
    const candidates = benefitRecoveryService.getPostOpCandidates();
    const metrics = benefitRecoveryService.getMetrics();
    res.json({ success: true, candidates, metrics });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/v1/revenue/benefit-recovery/metrics
router.get('/benefit-recovery/metrics', (_req: Request, res: Response) => {
  try {
    const metrics = benefitRecoveryService.getMetrics();
    res.json({ success: true, metrics });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== DORMANT PATIENT AI REACTIVATION ENDPOINTS ====================

// GET /api/v1/revenue/dormant/patients
router.get('/dormant/patients', (req: Request, res: Response) => {
  try {
    const stage = req.query.stage as string | undefined;
    const patients = dormantReactivationService.getDormantPatients(stage);
    const stats = dormantReactivationService.getStats();
    res.json({ success: true, patients, stats });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/v1/revenue/dormant/launch
router.post('/dormant/launch', (req: Request, res: Response) => {
  try {
    const { patientIds, patientId } = req.body || {};
    let resolvedIds: string[] = [];

    if (Array.isArray(patientIds) && patientIds.length > 0) {
      resolvedIds = patientIds;
    } else if (typeof patientId === 'string' && patientId.trim().length > 0) {
      resolvedIds = [patientId.trim()];
    } else {
      // Launch for all currently pending dormant patients if no specific ID was passed
      resolvedIds = dormantReactivationService
        .getDormantPatients('pending')
        .map((p) => p.id);
    }

    if (resolvedIds.length === 0) {
      return res.status(400).json({ success: false, message: 'No eligible dormant patient IDs provided or found.' });
    }

    const result = dormantReactivationService.launchDripSequence(resolvedIds);
    const stats = dormantReactivationService.getStats();
    res.json({ ...result, stats });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/v1/revenue/dormant/simulate-response
const handleSimulateDormantResponse = (req: Request, res: Response) => {
  try {
    const { patientId, action, replyText } = req.body;
    if (!patientId) {
      return res.status(400).json({ success: false, message: 'patientId is required.' });
    }
    const result = dormantReactivationService.simulatePatientResponse(patientId, action, replyText);
    const stats = dormantReactivationService.getStats();
    res.json({ ...result, stats });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

router.post('/dormant/simulate-response', handleSimulateDormantResponse);
router.post('/revenue/dormant/simulate-response', handleSimulateDormantResponse);

// GET /api/v1/revenue/dormant/stats
router.get('/dormant/stats', (_req: Request, res: Response) => {
  try {
    const stats = dormantReactivationService.getStats();
    res.json({ success: true, stats });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

/**
 * POST /api/v1/revenue/bant/evaluate
 * Evaluates high-ticket dental lead BANT & MEDDIC fit score (0-100)
 * Supports both direct clinical signals and interactive playbook simulator answers
 */
router.post('/bant/evaluate', async (req: Request, res: Response) => {
  try {
    const {
      treatment,
      hasInsuranceOrFinancing,
      isSelfDecisionMaker,
      urgencyStatement,
      hasActiveSymptomsOrLifeEvent,
      targetBookingDays,
      answers,
    } = req.body || {};

    const { leadQualificationService } = await import('../services/revenue/lead-qualification.service.js');

    // Support interactive simulator answers from DentalObjectionPlaybookModal
    if (answers && typeof answers === 'object') {
      const budgetMap: Record<string, number> = {
        has_hsa: 25,
        monthly_financing: 20,
        ppo_insurance_only: 14,
        price_shopping: 6,
      };
      const authorityMap: Record<string, number> = {
        sole_decision_maker: 25,
        joint_spouse_on_call: 20,
        needs_spouse_approval: 12,
        parent_guardian: 10,
      };
      const needMap: Record<string, number> = {
        acute_pain: 25,
        wedding_event: 22,
        missing_tooth: 20,
        cosmetic_curiosity: 12,
      };
      const timingMap: Record<string, number> = {
        immediate: 25,
        within_30_days: 18,
        within_3_months: 12,
        someday: 5,
      };

      const bScore = budgetMap[answers.budget] ?? 18;
      const aScore = authorityMap[answers.authority] ?? 18;
      const nScore = needMap[answers.need] ?? 18;
      const tScore = timingMap[answers.timing] ?? 15;
      const score = bScore + aScore + nScore + tScore;

      const grade =
        score >= 80
          ? 'HOT'
          : score >= 60
          ? 'WARM'
          : score >= 40
          ? 'NURTURE'
          : 'UNQUALIFIED';

      const recommendedNextStep =
        grade === 'HOT'
          ? 'Offer same-week priority chair slot + $0-down CareCredit/Sunbit pre-qualification link'
          : grade === 'WARM'
          ? 'Send 3D Smile Simulation preview & schedule 15-min treatment coordinator consult'
          : 'Enroll in 30-day educational WhatsApp nurture drip with financing breakdown';

      const bant = leadQualificationService.evaluateBant({
        treatment: answers.need === 'acute_pain' ? 'Emergency Restorative / Implant' : 'Cosmetic Veneers / Invisalign',
        hasInsuranceOrFinancing: answers.budget === 'has_hsa' || answers.budget === 'monthly_financing',
        isSelfDecisionMaker: answers.authority === 'sole_decision_maker',
        hasActiveSymptomsOrLifeEvent: answers.need === 'acute_pain' || answers.need === 'wedding_event',
        targetBookingDays: answers.timing === 'immediate' ? 3 : answers.timing === 'within_30_days' ? 14 : 45,
      });

      return res.status(200).json({
        success: true,
        bant,
        qualification: {
          score,
          grade,
          breakdown: {
            budget: bScore,
            authority: aScore,
            need: nScore,
            timing: tScore,
          },
          recommendedNextStep,
        },
      });
    }

    if (!treatment) {
      return res.status(400).json({ success: false, message: 'treatment string is required.' });
    }

    const bant = leadQualificationService.evaluateBant({
      treatment,
      hasInsuranceOrFinancing: Boolean(hasInsuranceOrFinancing),
      isSelfDecisionMaker: isSelfDecisionMaker !== false,
      urgencyStatement,
      hasActiveSymptomsOrLifeEvent: Boolean(hasActiveSymptomsOrLifeEvent),
      targetBookingDays: Number(targetBookingDays) || 14,
    });

    const grade =
      bant.totalScore >= 80
        ? 'HOT'
        : bant.totalScore >= 60
        ? 'WARM'
        : bant.totalScore >= 40
        ? 'NURTURE'
        : 'UNQUALIFIED';

    res.status(200).json({
      success: true,
      bant,
      qualification: {
        score: bant.totalScore,
        grade,
        breakdown: {
          budget: bant.budget,
          authority: bant.authority,
          need: bant.need,
          timing: bant.timeline,
        },
        recommendedNextStep: bant.summary,
      },
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

/**
 * GET /api/v1/revenue/objections/rebuttal
 * Generates LAER framework dental objection response & SMS script
 */
router.get('/objections/rebuttal', async (req: Request, res: Response) => {
  try {
    const category = (req.query.category as any) || 'price';
    const patientName = (req.query.patientName as string) || 'Valued Patient';
    const doctorName = (req.query.doctorName as string) || 'Dr. Sarah Jensen, DDS';

    const { leadQualificationService } = await import('../services/revenue/lead-qualification.service.js');
    const rebuttal = leadQualificationService.getObjectionRebuttal(category, patientName, doctorName);

    res.status(200).json({ success: true, rebuttal });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
