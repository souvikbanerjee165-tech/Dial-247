/**
 * Autonomous Multi-Line Voice Inquiries & Intelligent Dental Call Triage Engine
 * Adapted and enhanced from newking9088/dental_office_ai_agent.
 * 
 * Provides:
 * 1. Real-time Multi-Line Call Concurrency (Lines 1-4 with live status tracking).
 * 2. 6-Category Dental Intent Classification (Emergency, New Patient, Reschedule, Insurance, Post-Op, Office Hours).
 * 3. Caller Sentiment & Triage Priority Scoring.
 * 4. Human Warm Transfer & Structured Receptionist Context Briefing Generator.
 */

import crypto from 'node:crypto';
import { requireAuthorizedClinicId } from '../../middleware/tenant.middleware.js';
import { SafeLogger } from '../../utils/safe-logger.js';

const SYNTHETIC_DEMO_CLINICS = new Set(['clinic-demo-sandbox', 'demo-sandbox']);

export type DentalCallIntent =
  | 'EMERGENCY_TOOTHACHE'
  | 'NEW_PATIENT_INTAKE'
  | 'EXISTING_PATIENT_RESCHEDULE'
  | 'INSURANCE_COPAY_INQUIRY'
  | 'POST_OP_CLINICAL_QUESTION'
  | 'OFFICE_HOURS_LOCATION';

export type TriagePriority = 'CRITICAL_URGENT' | 'HIGH_PRODUCTION' | 'MEDIUM' | 'ROUTINE';
export type CallerSentiment = 'anxious' | 'urgent' | 'frustrated' | 'neutral' | 'positive';
export type LineStatus = 'ringing' | 'active_ai' | 'warm_transfer_pending' | 'completed' | 'on_hold';
export type CampaignSource =
  | 'GOOGLE_SEARCH_ADS'
  | 'META_IMPLANT_ADS'
  | 'GOOGLE_MAPS_ORGANIC'
  | 'DORMANT_RECALL_OUTBOUND'
  | 'DIRECT_PATIENT';

export type OutboundRecallReason =
  | 'UNCONFIRMED_24H_APPT'
  | 'EXPIRING_YEAR_END_BENEFITS'
  | 'HYGIENE_6M_OVERDUE'
  | 'UNSCHEDULED_TREATMENT_PLAN';

export interface OutboundVoiceRecallRecord {
  callId: string;
  clinicId: string;
  patientNameMasked: string;
  patientPhoneMasked: string;
  recallReason: OutboundRecallReason;
  status: 'dispatched_ai_voice';
  engine: 'kokoro-82m-telnyx-voice';
  scriptPreview: string;
  estimatedProductionUsd: number;
  preferredSlot?: string;
  timestampIso: string;
}

export interface CallLineItem {
  clinicId: string;
  lineId: string;
  lineNumber: number;
  callerName: string;
  callerPhone: string;
  status: LineStatus;
  startedAtIso: string;
  durationSeconds: number;
  intent: DentalCallIntent;
  priority: TriagePriority;
  sentiment: CallerSentiment;
  confidenceScore: number;
  recommendedAction: string;
  currentTurnSpeaker: 'patient' | 'ai_agent' | 'human_receptionist';
  campaignSource?: CampaignSource;
  utmCampaign?: string;
  estimatedProductionUsd?: number;
  callDirection?: 'inbound' | 'outbound_recall';
  transcript: Array<{ speaker: 'patient' | 'ai_agent'; text: string; timeIso: string }>;
  warmTransferBriefing?: {
    callerSummary: string;
    identifiedNeed: string;
    suggestedResolution: string;
    transferredTo: string;
    timestampIso: string;
  };
}

export interface TriageClassificationResult {
  intent: DentalCallIntent;
  priority: TriagePriority;
  sentiment: CallerSentiment;
  confidenceScore: number;
  recommendedAction: string;
  extractedEntities: {
    patientName?: string;
    toothOrArea?: string;
    insuranceCarrier?: string;
    urgencySymptoms: string[];
    requestedDateOrTime?: string;
  };
}

export class DentalCallTriageService {
  private static instance: DentalCallTriageService;

  // Clinic-partitioned concurrent telephone lines (Map<clinicId, Map<lineId, CallLineItem>>)
  private linesByClinic: Map<string, Map<string, CallLineItem>> = new Map();
  // Clinic-partitioned outbound AI voice recall log (kept separate so switchboard line-1..4 counts never drift)
  private outboundRecallByClinic: Map<string, OutboundVoiceRecallRecord[]> = new Map();

  private constructor() {
    this.seedDemoSandboxLines('clinic-demo-sandbox');
  }

  public static getInstance(): DentalCallTriageService {
    if (!DentalCallTriageService.instance) {
      DentalCallTriageService.instance = new DentalCallTriageService();
    }
    return DentalCallTriageService.instance;
  }

  private getClinicLinesMap(explicitClinicId?: string): { clinicId: string; map: Map<string, CallLineItem> } {
    const clinicId = requireAuthorizedClinicId(explicitClinicId);
    let map = this.linesByClinic.get(clinicId);
    if (!map) {
      map = new Map<string, CallLineItem>();
      this.linesByClinic.set(clinicId, map);
      if (SYNTHETIC_DEMO_CLINICS.has(clinicId)) {
        this.seedDemoSandboxLines(clinicId);
        map = this.linesByClinic.get(clinicId)!;
      }
    }
    return { clinicId, map };
  }

  private seedDemoSandboxLines(clinicId: string): void {
    const now = Date.now();
    const map = new Map<string, CallLineItem>();
    const seeded: CallLineItem[] = [
      {
        clinicId,
        lineId: 'line-1',
        lineNumber: 1,
        callerName: 'Eleanor Vance',
        callerPhone: '+1 (555) 776-5544',
        status: 'active_ai',
        startedAtIso: new Date(now - 74 * 1000).toISOString(),
        durationSeconds: 74,
        intent: 'EMERGENCY_TOOTHACHE',
        priority: 'CRITICAL_URGENT',
        sentiment: 'urgent',
        confidenceScore: 0.96,
        recommendedAction:
          'Reserve same-day emergency buffer slot (11:30 AM with Dr. Jensen). Advise cold compress; warn against aspirin directly on gums.',
        currentTurnSpeaker: 'ai_agent',
        campaignSource: 'GOOGLE_SEARCH_ADS',
        utmCampaign: 'emergency-crown-search',
        estimatedProductionUsd: 1250,
        callDirection: 'inbound',
        transcript: [
          {
            speaker: 'ai_agent',
            text: 'Thank you for calling EnamelSoft Modern Dental. This is Emily, your AI care receptionist. How can I help you today?',
            timeIso: new Date(now - 70 * 1000).toISOString(),
          },
          {
            speaker: 'patient',
            text: 'Hi Emily, I woke up with severe throbbing pain on my lower left tooth #19. It is swollen and I cannot chew.',
            timeIso: new Date(now - 55 * 1000).toISOString(),
          },
          {
            speaker: 'ai_agent',
            text: 'I am so sorry to hear you are in severe pain, Eleanor. We hold emergency buffer appointments every day for acute toothaches. Let me check Dr. Jensen’s morning schedule for you right now.',
            timeIso: new Date(now - 35 * 1000).toISOString(),
          },
          {
            speaker: 'patient',
            text: 'Thank you so much. Can I get in before noon? The cold water makes it spike terribly.',
            timeIso: new Date(now - 15 * 1000).toISOString(),
          },
        ],
      },
      {
        clinicId,
        lineId: 'line-2',
        lineNumber: 2,
        callerName: 'Marcus Sterling',
        callerPhone: '+1 (555) 456-7890',
        status: 'active_ai',
        startedAtIso: new Date(now - 140 * 1000).toISOString(),
        durationSeconds: 140,
        intent: 'NEW_PATIENT_INTAKE',
        priority: 'HIGH_PRODUCTION',
        sentiment: 'positive',
        confidenceScore: 0.94,
        recommendedAction:
          'Capture MetLife PPO Member ID; book 60-min Comprehensive Exam + Full-Mouth Series (FMX) + Prophy.',
        currentTurnSpeaker: 'patient',
        campaignSource: 'META_IMPLANT_ADS',
        utmCampaign: 'zirconia-arch-q4',
        estimatedProductionUsd: 4200,
        callDirection: 'inbound',
        transcript: [
          {
            speaker: 'ai_agent',
            text: 'Good morning! EnamelSoft Dental, Dr. Sarah Jensen’s office. How can I assist you?',
            timeIso: new Date(now - 135 * 1000).toISOString(),
          },
          {
            speaker: 'patient',
            text: 'Hi, I just moved to the neighborhood and I need to establish care for a routine cleaning, exam, and maybe look into teeth whitening.',
            timeIso: new Date(now - 110 * 1000).toISOString(),
          },
          {
            speaker: 'ai_agent',
            text: 'Welcome to the neighborhood, Marcus! We would love to take care of your smile. We have an opening this Thursday at 2:00 PM for our comprehensive new patient exam and 3D digital imaging. Would that work for you?',
            timeIso: new Date(now - 85 * 1000).toISOString(),
          },
          {
            speaker: 'patient',
            text: 'Thursday at 2 PM is perfect. Do you accept Total Cigna DPPO or MetLife?',
            timeIso: new Date(now - 50 * 1000).toISOString(),
          },
        ],
      },
      {
        clinicId,
        lineId: 'line-3',
        lineNumber: 3,
        callerName: 'Amanda Cole',
        callerPhone: '+1 (555) 332-9011',
        status: 'warm_transfer_pending',
        startedAtIso: new Date(now - 210 * 1000).toISOString(),
        durationSeconds: 210,
        intent: 'INSURANCE_COPAY_INQUIRY',
        priority: 'MEDIUM',
        sentiment: 'anxious',
        confidenceScore: 0.91,
        recommendedAction:
          'Warm Transfer to Front Desk Receptionist (Sarah). Verified MetLife Dental PPO. Patient requesting pre-authorization breakdown for crown.',
        currentTurnSpeaker: 'human_receptionist',
        campaignSource: 'DORMANT_RECALL_OUTBOUND',
        utmCampaign: 'q4-expiring-benefits',
        estimatedProductionUsd: 680,
        callDirection: 'inbound',
        transcript: [
          {
            speaker: 'patient',
            text: 'Can I please speak to a human billing specialist about my porcelain crown estimate?',
            timeIso: new Date(now - 45 * 1000).toISOString(),
          },
          {
            speaker: 'ai_agent',
            text: 'Of course, Amanda! I am transferring you directly to Sarah at our front desk right now with your MetLife dental chart open.',
            timeIso: new Date(now - 30 * 1000).toISOString(),
          },
        ],
        warmTransferBriefing: {
          callerSummary: 'Amanda Cole (DOB 1989-04-12, Member ID MET-987654321).',
          identifiedNeed: 'Questioning out-of-pocket coinsurance for tooth #19 porcelain crown ($1,250 gross fee).',
          suggestedResolution:
            'MetLife covers 50% for Major Prosthodontics after $50 deductible. True estimated copay is $650.',
          transferredTo: 'Front Desk Receptionist (Sarah)',
          timestampIso: new Date(now - 25 * 1000).toISOString(),
        },
      },
      {
        clinicId,
        lineId: 'line-4',
        lineNumber: 4,
        callerName: 'David Kim',
        callerPhone: '+1 (555) 887-2341',
        status: 'completed',
        startedAtIso: new Date(now - 380 * 1000).toISOString(),
        durationSeconds: 115,
        intent: 'EXISTING_PATIENT_RESCHEDULE',
        priority: 'MEDIUM',
        sentiment: 'neutral',
        confidenceScore: 0.98,
        recommendedAction:
          'Rescheduled hygiene recall from Friday 9 AM to next Tuesday at 3 PM without fee penalty.',
        currentTurnSpeaker: 'ai_agent',
        campaignSource: 'GOOGLE_MAPS_ORGANIC',
        utmCampaign: 'local-seo-maps',
        estimatedProductionUsd: 950,
        callDirection: 'inbound',
        transcript: [
          {
            speaker: 'patient',
            text: 'Hi, I need to push my cleaning back to next week because of a work conflict.',
            timeIso: new Date(now - 360 * 1000).toISOString(),
          },
          {
            speaker: 'ai_agent',
            text: 'I can certainly help you reschedule that, David. Next Tuesday at 3:00 PM is open with our hygienist. Shall I lock that in for you?',
            timeIso: new Date(now - 330 * 1000).toISOString(),
          },
          {
            speaker: 'patient',
            text: 'Yes, perfect. Thank you Emily.',
            timeIso: new Date(now - 300 * 1000).toISOString(),
          },
        ],
      },
    ];

    for (const line of seeded) {
      map.set(line.lineId, line);
    }
    this.linesByClinic.set(clinicId, map);
  }

  /**
   * Evaluates text transcript and determines the dental intent, urgency, sentiment & action
   */
  public classifyCall(transcriptText: string, _clinicId?: string): TriageClassificationResult {
    const text = transcriptText.toLowerCase();

    const symptoms: string[] = [];
    if (text.includes('throbbing') || text.includes('severe pain') || text.includes('hurts so bad')) {
      symptoms.push('Severe acute dental pain');
    }
    if (text.includes('swollen') || text.includes('swelling') || text.includes('abscess')) {
      symptoms.push('Facial or gingival swelling');
    }
    if (text.includes('broken') || text.includes('cracked') || text.includes('chipped')) {
      symptoms.push('Tooth fracture / trauma');
    }
    if (text.includes('bleeding')) {
      symptoms.push('Active oral bleeding');
    }

    // Tooth detection
    const toothMatch = transcriptText.match(/(?:tooth\s*(?:#|number)?\s*)(\d{1,2})/i);
    const toothOrArea = toothMatch ? `Tooth #${toothMatch[1]}` : undefined;

    // Insurance carrier detection
    let insuranceCarrier: string | undefined;
    if (text.includes('metlife')) insuranceCarrier = 'MetLife Dental PPO';
    else if (text.includes('cigna')) insuranceCarrier = 'Total Cigna DPPO';
    else if (text.includes('delta')) insuranceCarrier = 'Delta Dental Premier';
    else if (text.includes('ameritas')) insuranceCarrier = 'Ameritas Dental';
    else if (text.includes('blue cross') || text.includes('bcbs')) insuranceCarrier = 'Anthem BCBS';

    // 1. Post-Op Clinical Intent (Preempts generic bleeding if related to recent procedure)
    const isPostOp =
      text.includes('post-op') ||
      text.includes('had an extraction') ||
      text.includes('pulled tooth') ||
      text.includes('yesterday') ||
      text.includes('stitches') ||
      text.includes('gauze');

    if (isPostOp) {
      return {
        intent: 'POST_OP_CLINICAL_QUESTION',
        priority: 'CRITICAL_URGENT',
        sentiment: 'anxious',
        confidenceScore: 0.92,
        recommendedAction:
          'Review post-operative care protocol with patient. If heavy bleeding persists past 4 hours or throbbing pain exceeds 7/10, trigger immediate doctor callback.',
        extractedEntities: {
          toothOrArea,
          urgencySymptoms: symptoms,
          insuranceCarrier,
        },
      };
    }

    // 2. Emergency Toothache Intent
    const isEmergency =
      symptoms.length > 0 ||
      text.includes('emergency') ||
      text.includes('fell out') ||
      text.includes("can't sleep") ||
      text.includes('infection');

    if (isEmergency) {
      return {
        intent: 'EMERGENCY_TOOTHACHE',
        priority: 'CRITICAL_URGENT',
        sentiment: text.includes('hurts') || text.includes('awful') ? 'urgent' : 'anxious',
        confidenceScore: 0.96,
        recommendedAction:
          'Reserve immediate same-day emergency buffer slot (11:30 AM or 3:45 PM). Reassure caller, advise cold compress externally, and warn against placing aspirin directly on gum tissue.',
        extractedEntities: {
          toothOrArea,
          urgencySymptoms: symptoms,
          insuranceCarrier,
        },
      };
    }

    // 3. New Patient Intent
    if (
      text.includes('new patient') ||
      text.includes('first time') ||
      text.includes('moved to') ||
      text.includes('establish care') ||
      text.includes('looking for a dentist') ||
      text.includes('cleaning and exam') ||
      text.includes('whitening')
    ) {
      return {
        intent: 'NEW_PATIENT_INTAKE',
        priority: 'HIGH_PRODUCTION',
        sentiment: 'positive',
        confidenceScore: 0.95,
        recommendedAction:
          'Capture insurance carrier & subscriber ID. Schedule 60-minute Comprehensive Oral Exam (D0150) + Full-Mouth Series (D0210) + Prophylaxis (D1110).',
        extractedEntities: {
          toothOrArea,
          urgencySymptoms: symptoms,
          insuranceCarrier,
        },
      };
    }

    // 4. Reschedule Intent
    if (
      text.includes('reschedule') ||
      text.includes('cancel') ||
      text.includes('move appointment') ||
      text.includes('push back') ||
      text.includes('change time') ||
      text.includes('running late')
    ) {
      return {
        intent: 'EXISTING_PATIENT_RESCHEDULE',
        priority: 'MEDIUM',
        sentiment: text.includes('sorry') ? 'neutral' : 'frustrated',
        confidenceScore: 0.94,
        recommendedAction:
          'Look up patient record in calendar; offer next 2 open matching operatory slots without cancellation fee.',
        extractedEntities: {
          toothOrArea,
          urgencySymptoms: symptoms,
          insuranceCarrier,
        },
      };
    }

    // 5. Insurance Copay Intent
    if (
      text.includes('insurance') ||
      text.includes('copay') ||
      text.includes('cost') ||
      text.includes('deductible') ||
      text.includes('in-network') ||
      text.includes('coverage')
    ) {
      return {
        intent: 'INSURANCE_COPAY_INQUIRY',
        priority: 'MEDIUM',
        sentiment: 'neutral',
        confidenceScore: 0.91,
        recommendedAction:
          'Run real-time EDI 271 eligibility clearinghouse lookup. Explain in-network PPO deductible ($50) and standard coinsurance (80% basic, 50% major).',
        extractedEntities: {
          toothOrArea,
          urgencySymptoms: symptoms,
          insuranceCarrier,
        },
      };
    }

    // 6. Routine Office Hours & Location
    return {
      intent: 'OFFICE_HOURS_LOCATION',
      priority: 'ROUTINE',
      sentiment: 'neutral',
      confidenceScore: 0.88,
      recommendedAction:
        'Confirm office location (450 Lexington Ave, Suite 400) and hours (Mon-Fri 8am-6pm, Sat 9am-2pm).',
      extractedEntities: {
        toothOrArea,
        urgencySymptoms: symptoms,
        insuranceCarrier,
      },
    };
  }

  /**
   * Retrieves all active and queued call lines for the authorized clinic
   */
  public getLines(clinicId?: string): CallLineItem[] {
    const { map } = this.getClinicLinesMap(clinicId);
    return Array.from(map.values()).sort((a, b) => a.lineNumber - b.lineNumber);
  }

  private estimateProductionByIntent(intent: DentalCallIntent): number {
    if (intent === 'EMERGENCY_TOOTHACHE') return 1250;
    if (intent === 'NEW_PATIENT_INTAKE') return 950;
    if (intent === 'INSURANCE_COPAY_INQUIRY') return 680;
    return 320;
  }

  /**
   * Simulates an inbound patient call on a selected line for the authorized clinic
   */
  public simulateInboundCall(input: {
    clinicId?: string;
    callerName: string;
    callerPhone: string;
    transcriptText: string;
    lineNumber?: number;
    campaignSource?: CampaignSource;
    utmCampaign?: string;
    estimatedProductionUsd?: number;
  }): CallLineItem {
    const { clinicId, map } = this.getClinicLinesMap(input.clinicId);
    const classification = this.classifyCall(input.transcriptText, clinicId);
    const lineNum = input.lineNumber || (map.size < 4 ? map.size + 1 : 1);
    const lineId = `line-${lineNum}`;
    const resolvedProduction =
      typeof input.estimatedProductionUsd === 'number' && Number.isFinite(input.estimatedProductionUsd)
        ? input.estimatedProductionUsd
        : this.estimateProductionByIntent(classification.intent);

    const newLine: CallLineItem = {
      clinicId,
      lineId,
      lineNumber: lineNum,
      callerName: input.callerName || 'Unknown Caller',
      callerPhone: input.callerPhone || '+1 (555) 234-5678',
      status: 'active_ai',
      startedAtIso: new Date().toISOString(),
      durationSeconds: 12,
      intent: classification.intent,
      priority: classification.priority,
      sentiment: classification.sentiment,
      confidenceScore: classification.confidenceScore,
      recommendedAction: classification.recommendedAction,
      currentTurnSpeaker: 'patient',
      campaignSource: input.campaignSource || 'DIRECT_PATIENT',
      utmCampaign: input.utmCampaign,
      estimatedProductionUsd: resolvedProduction,
      callDirection: 'inbound',
      transcript: [
        {
          speaker: 'patient',
          text: input.transcriptText,
          timeIso: new Date().toISOString(),
        },
      ],
    };

    map.set(lineId, newLine);
    return newLine;
  }

  /**
   * Executes a seamless Warm Transfer from AI Agent to Human Receptionist within the authorized clinic
   */
  public initiateWarmTransfer(
    lineId: string,
    transferredTo = 'Front Desk Receptionist (Sarah)',
    clinicId?: string
  ): CallLineItem | null {
    const { map } = this.getClinicLinesMap(clinicId);
    const line = map.get(lineId);
    if (!line) {
      return null;
    }

    line.status = 'warm_transfer_pending';
    line.currentTurnSpeaker = 'human_receptionist';
    line.warmTransferBriefing = {
      callerSummary: `${line.callerName} (${line.callerPhone}) • Call Priority: ${line.priority}`,
      identifiedNeed: `Caller Intent: ${line.intent}. Inquired regarding: ${line.recommendedAction}`,
      suggestedResolution: `Warm transfer initiated. Greet patient by name without asking them to repeat symptoms.`,
      transferredTo,
      timestampIso: new Date().toISOString(),
    };

    return line;
  }

  /**
   * Resolves/completes an active call within the authorized clinic
   */
  public completeCall(lineId: string, clinicId?: string): boolean {
    const { map } = this.getClinicLinesMap(clinicId);
    const line = map.get(lineId);
    if (line) {
      line.status = 'completed';
      return true;
    }
    return false;
  }

  /**
   * Aggregates inbound & outbound calls by campaign source so clinic owners see Ad Spend -> Booked Production ROI.
   */
  public getMarketingAttributionSummary(clinicId?: string): {
    clinicId: string;
    totalAttributedCalls: number;
    highValueCalls: number;
    totalEstimatedProductionUsd: number;
    modeledMonthlyAdSpendUsd: number;
    blendedRoasMultiple: number;
    outboundRecallDispatchedCount: number;
    byChannel: Array<{
      channel: CampaignSource;
      calls: number;
      highValueCalls: number;
      estimatedProductionUsd: number;
      modeledSpendUsd: number;
    }>;
  } {
    const { clinicId: resolvedClinicId, map } = this.getClinicLinesMap(clinicId);
    const outbound = this.outboundRecallByClinic.get(resolvedClinicId) || [];

    const SPEND_MAP: Record<CampaignSource, number> = {
      GOOGLE_SEARCH_ADS: 1200,
      META_IMPLANT_ADS: 1500,
      GOOGLE_MAPS_ORGANIC: 0,
      DORMANT_RECALL_OUTBOUND: 150,
      DIRECT_PATIENT: 0,
    };

    const grouped = new Map<
      CampaignSource,
      { calls: number; highValueCalls: number; estimatedProductionUsd: number }
    >();

    for (const line of map.values()) {
      const channel: CampaignSource = line.campaignSource || 'DIRECT_PATIENT';
      const entry = grouped.get(channel) || { calls: 0, highValueCalls: 0, estimatedProductionUsd: 0 };
      entry.calls += 1;
      if (line.priority === 'CRITICAL_URGENT' || line.priority === 'HIGH_PRODUCTION') {
        entry.highValueCalls += 1;
      }
      entry.estimatedProductionUsd +=
        typeof line.estimatedProductionUsd === 'number'
          ? line.estimatedProductionUsd
          : this.estimateProductionByIntent(line.intent);
      grouped.set(channel, entry);
    }

    for (const rec of outbound) {
      const entry = grouped.get('DORMANT_RECALL_OUTBOUND') || {
        calls: 0,
        highValueCalls: 0,
        estimatedProductionUsd: 0,
      };
      entry.calls += 1;
      entry.highValueCalls += 1;
      entry.estimatedProductionUsd += rec.estimatedProductionUsd;
      grouped.set('DORMANT_RECALL_OUTBOUND', entry);
    }

    let totalAttributedCalls = 0;
    let highValueCalls = 0;
    let totalEstimatedProductionUsd = 0;
    let modeledMonthlyAdSpendUsd = 0;

    const byChannel = Array.from(grouped.entries()).map(([channel, stats]) => {
      const spend = SPEND_MAP[channel] || 0;
      totalAttributedCalls += stats.calls;
      highValueCalls += stats.highValueCalls;
      totalEstimatedProductionUsd += stats.estimatedProductionUsd;
      modeledMonthlyAdSpendUsd += spend;
      return {
        channel,
        calls: stats.calls,
        highValueCalls: stats.highValueCalls,
        estimatedProductionUsd: stats.estimatedProductionUsd,
        modeledSpendUsd: spend,
      };
    });

    const blendedRoasMultiple =
      modeledMonthlyAdSpendUsd > 0
        ? Math.round((totalEstimatedProductionUsd / modeledMonthlyAdSpendUsd) * 10) / 10
        : totalEstimatedProductionUsd > 0
        ? totalAttributedCalls
        : 0;

    return {
      clinicId: resolvedClinicId,
      totalAttributedCalls,
      highValueCalls,
      totalEstimatedProductionUsd,
      modeledMonthlyAdSpendUsd,
      blendedRoasMultiple,
      outboundRecallDispatchedCount: outbound.length,
      byChannel,
    };
  }

  /**
   * Triggers a proactive Outbound AI Voice Recall / 24h Confirmation call via Kokoro-82M + Telnyx Voice.
   * Patient metadata is masked before logging via SafeLogger.
   */
  public triggerOutboundVoiceRecall(input: {
    clinicId?: string;
    patientName: string;
    patientPhone: string;
    recallReason: OutboundRecallReason;
    unusedBenefitUsd?: number;
    procedureName?: string;
    preferredSlot?: string;
  }): OutboundVoiceRecallRecord {
    const { clinicId: resolvedClinicId } = this.getClinicLinesMap(input.clinicId);
    const firstName = (input.patientName || 'Patient').trim().split(/\s+/)[0] || 'there';
    const benefitText =
      typeof input.unusedBenefitUsd === 'number' && input.unusedBenefitUsd > 0
        ? ` including roughly $${Math.round(input.unusedBenefitUsd).toLocaleString()} in unused dental benefits`
        : '';
    const procedureLabel = (input.procedureName || 'comprehensive hygiene or restorative care').trim();
    const slotLabel = (input.preferredSlot || 'Thursday at 10:00 AM').trim();

    let scriptPreview: string;
    let estimatedProductionUsd = 480;

    switch (input.recallReason) {
      case 'UNCONFIRMED_24H_APPT':
        scriptPreview = `Hi ${firstName}, this is Sarah calling from your dental clinic to confirm your upcoming visit for ${procedureLabel} around ${slotLabel}. Press 1 or say yes to confirm your chair.`;
        estimatedProductionUsd = 350;
        break;
      case 'EXPIRING_YEAR_END_BENEFITS':
        scriptPreview = `Hi ${firstName}, this is Sarah from your dental office. Our records show coverage remaining before December 31st${benefitText}. Would you like me to reserve ${slotLabel} for your ${procedureLabel}?`;
        estimatedProductionUsd = 1150;
        break;
      case 'UNSCHEDULED_TREATMENT_PLAN':
        scriptPreview = `Hi ${firstName}, Dr. Jensen asked me to check in regarding your recommended ${procedureLabel}${benefitText}. We opened a priority slot around ${slotLabel} if you would like me to hold it.`;
        estimatedProductionUsd = 1350;
        break;
      case 'HYGIENE_6M_OVERDUE':
      default:
        scriptPreview = `Hi ${firstName}, this is Sarah calling from your dental team — it has been over 6 months since your last cleaning. Would you like me to hold ${slotLabel} for your checkup and polishing?`;
        estimatedProductionUsd = 295;
        break;
    }

    const record: OutboundVoiceRecallRecord = {
      callId: `recall-voice-${crypto.randomBytes(5).toString('hex')}`,
      clinicId: resolvedClinicId,
      patientNameMasked: SafeLogger.maskPatientName(input.patientName),
      patientPhoneMasked: SafeLogger.maskPhone(input.patientPhone),
      recallReason: input.recallReason,
      status: 'dispatched_ai_voice',
      engine: 'kokoro-82m-telnyx-voice',
      scriptPreview: SafeLogger.redactClinicalText(scriptPreview),
      estimatedProductionUsd,
      preferredSlot: input.preferredSlot,
      timestampIso: new Date().toISOString(),
    };

    const existing = this.outboundRecallByClinic.get(resolvedClinicId) || [];
    existing.unshift(record);
    this.outboundRecallByClinic.set(resolvedClinicId, existing);

    SafeLogger.info('[DentalCallTriageService] Dispatched outbound AI voice recall call', {
      clinicId: resolvedClinicId,
      callId: record.callId,
      patientName: input.patientName,
      phone: input.patientPhone,
      recallReason: input.recallReason,
    });

    return record;
  }

  public getOutboundVoiceRecalls(clinicId?: string): OutboundVoiceRecallRecord[] {
    const { clinicId: resolvedClinicId } = this.getClinicLinesMap(clinicId);
    return [...(this.outboundRecallByClinic.get(resolvedClinicId) || [])];
  }
}

export const dentalCallTriageService = DentalCallTriageService.getInstance();
