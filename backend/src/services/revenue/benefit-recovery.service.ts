/**
 * Benefit Recovery & Unscheduled Treatment Campaign Service
 * Identifies patients with diagnosed untreated procedures and expiring dental insurance benefits.
 * Generates high-converting multi-channel recovery campaigns to fill hygiene and restorative chairs.
 */

export interface DiagnosedProcedure {
  code: string;
  name: string;
  tooth?: string;
  fee: number;
  estInsuranceCoverage: number;
  patientOutofPocket: number;
  diagnosedDate: string;
}

export type BenefitRecoveryStatus =
  | 'discovered'
  | 'outreach_queued'
  | 'outreach_sent'
  | 'patient_replied'
  | 'call_in_progress'
  | 'call_completed'
  | 'voicemail_left'
  | 'call_transferred'
  | 'appointment_booked'
  | 'completed';

export type OutreachChannel = 'sms' | 'whatsapp' | 'email' | 'voice_call';

export interface BenefitRecoveryCandidate {
  id: string;
  patientId: string;
  patientName: string;
  patientPhone: string;
  patientEmail: string;
  insurancePayer: string;
  policyGroup: string;
  annualMaximum: number;
  benefitsRemaining: number;
  benefitExpirationDate: string;
  diagnosedProcedures: DiagnosedProcedure[];
  totalTreatmentFee: number;
  totalCoveredByInsurance: number;
  totalPatientCost: number;
  status: BenefitRecoveryStatus;
  lastOutreachChannel?: OutreachChannel;
  lastOutreachSentAt?: string;
  bookedAppointmentSlot?: string;
  recoveredValue: number;
  // Outbound Voice & Clinical Call Radar Fields
  callOutcome?: 'voicemail_left' | 'appointment_booked' | 'transferred' | 'rescheduled' | 'declined' | 'completed';
  callDurationSeconds?: number;
  callTranscriptSnippet?: string;
  lastCallAt?: string;
  postOpProcedure?: string;
  postOpDaysAgo?: number;
}

export interface BenefitRecoveryMetrics {
  totalPipelineValue: number;
  totalExpiringBenefits: number;
  recoveredProductionValue: number;
  candidateCount: number;
  campaignsSentCount: number;
  bookedCount: number;
  voiceCallsCount: number;
  voicemailsLeftCount: number;
  transferredCount: number;
  roiMultiple: string; // e.g. "11.2x"
  targetBenefitExpirationDate: string;
}

export class BenefitRecoveryService {
  private static instance: BenefitRecoveryService;

  // In-memory candidate pool with realistic clinical dental cases
  private candidates: BenefitRecoveryCandidate[] = [
    {
      id: 'rec-001',
      patientId: 'pat-101',
      patientName: 'Marcus Vance',
      patientPhone: '+1 (555) 234-8891',
      patientEmail: 'marcus.vance@example.com',
      insurancePayer: 'Delta Dental Premier PPO',
      policyGroup: 'GRP-88201',
      annualMaximum: 2000,
      benefitsRemaining: 1450,
      benefitExpirationDate: 'December 31',
      diagnosedProcedures: [
        {
          code: 'D2740',
          name: 'Porcelain/Ceramic Substrate Crown',
          tooth: 'Tooth #19 (Lower Left Molar)',
          fee: 1450,
          estInsuranceCoverage: 1015, // 70% coverage
          patientOutofPocket: 435,
          diagnosedDate: '2026-06-12',
        },
      ],
      totalTreatmentFee: 1450,
      totalCoveredByInsurance: 1015,
      totalPatientCost: 435,
      status: 'discovered',
      recoveredValue: 0,
      postOpProcedure: 'Tooth #19 Surgical Crown Lengthening & Core',
      postOpDaysAgo: 1,
    },
    {
      id: 'rec-002',
      patientId: 'pat-102',
      patientName: 'Elena Rostova',
      patientPhone: '+1 (555) 345-9922',
      patientEmail: 'elena.rostova@example.com',
      insurancePayer: 'MetLife PDP Plus',
      policyGroup: 'MET-44910',
      annualMaximum: 2500,
      benefitsRemaining: 1820,
      benefitExpirationDate: 'December 31',
      diagnosedProcedures: [
        {
          code: 'D4341',
          name: 'Periodontal Scaling & Root Planing (Upper Right & Lower Left)',
          tooth: 'Quad 1 & Quad 3',
          fee: 680,
          estInsuranceCoverage: 544, // 80% coverage
          patientOutofPocket: 136,
          diagnosedDate: '2026-07-04',
        },
        {
          code: 'D2392',
          name: 'Resin Composite - 2 Surfaces Posterior',
          tooth: 'Tooth #14 MO',
          fee: 340,
          estInsuranceCoverage: 272,
          patientOutofPocket: 68,
          diagnosedDate: '2026-07-04',
        },
      ],
      totalTreatmentFee: 1020,
      totalCoveredByInsurance: 816,
      totalPatientCost: 204,
      status: 'outreach_sent',
      lastOutreachChannel: 'sms',
      lastOutreachSentAt: new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString(),
      recoveredValue: 0,
      postOpProcedure: 'Quad 1 & Quad 3 Deep Periodontal Scaling & Root Planing',
      postOpDaysAgo: 1,
    },
    {
      id: 'rec-003',
      patientId: 'pat-103',
      patientName: 'David K. Reynolds',
      patientPhone: '+1 (555) 876-1234',
      patientEmail: 'david.reynolds@example.com',
      insurancePayer: 'Cigna Total DPPO',
      policyGroup: 'CIG-99120',
      annualMaximum: 1500,
      benefitsRemaining: 1200,
      benefitExpirationDate: 'December 31',
      diagnosedProcedures: [
        {
          code: 'D9944',
          name: 'Occlusal Guard - Hard Appliance (Bruxism Nightguard)',
          tooth: 'Full Maxillary Arch',
          fee: 650,
          estInsuranceCoverage: 520,
          patientOutofPocket: 130,
          diagnosedDate: '2026-05-18',
        },
        {
          code: 'D2750',
          name: 'Crown - Porcelain Fused to High Noble Metal',
          tooth: 'Tooth #30',
          fee: 1350,
          estInsuranceCoverage: 680, // Cap reached
          patientOutofPocket: 670,
          diagnosedDate: '2026-05-18',
        },
      ],
      totalTreatmentFee: 2000,
      totalCoveredByInsurance: 1200,
      totalPatientCost: 800,
      status: 'appointment_booked',
      lastOutreachChannel: 'whatsapp',
      lastOutreachSentAt: new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString(),
      bookedAppointmentSlot: 'Friday, Oct 9 at 2:00 PM',
      recoveredValue: 2000,
    },
    {
      id: 'rec-004',
      patientId: 'pat-104',
      patientName: 'Jessica Holloway',
      patientPhone: '+1 (555) 789-4321',
      patientEmail: 'jessica.h@example.com',
      insurancePayer: 'Guardian DentalGuard Preferred',
      policyGroup: 'GD-33120',
      annualMaximum: 2000,
      benefitsRemaining: 1650,
      benefitExpirationDate: 'December 31',
      diagnosedProcedures: [
        {
          code: 'D3330',
          name: 'Endodontic Therapy - Molar Tooth (Root Canal)',
          tooth: 'Tooth #3 (Upper Right First Molar)',
          fee: 1400,
          estInsuranceCoverage: 1120,
          patientOutofPocket: 280,
          diagnosedDate: '2026-08-11',
        },
        {
          code: 'D2950',
          name: 'Core Buildup, Including Any Pins',
          tooth: 'Tooth #3',
          fee: 380,
          estInsuranceCoverage: 304,
          patientOutofPocket: 76,
          diagnosedDate: '2026-08-11',
        },
      ],
      totalTreatmentFee: 1780,
      totalCoveredByInsurance: 1424,
      totalPatientCost: 356,
      status: 'appointment_booked',
      lastOutreachChannel: 'sms',
      lastOutreachSentAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
      bookedAppointmentSlot: 'Thursday, Oct 8 at 10:30 AM',
      recoveredValue: 1780,
    },
    {
      id: 'rec-005',
      patientId: 'pat-105',
      patientName: 'Carlos Mendonca',
      patientPhone: '+1 (555) 456-7890',
      patientEmail: 'carlos.m@example.com',
      insurancePayer: 'Aetna Dental DMO/PPO',
      policyGroup: 'AET-77189',
      annualMaximum: 1750,
      benefitsRemaining: 1350,
      benefitExpirationDate: 'December 31',
      diagnosedProcedures: [
        {
          code: 'D6010',
          name: 'Surgical Placement of Implant Body - Endosteal',
          tooth: 'Tooth #12 (Upper First Premolar)',
          fee: 2400,
          estInsuranceCoverage: 1200, // Policy maximum cap
          patientOutofPocket: 1200,
          diagnosedDate: '2026-04-20',
        },
      ],
      totalTreatmentFee: 2400,
      totalCoveredByInsurance: 1200,
      totalPatientCost: 1200,
      status: 'discovered',
      recoveredValue: 0,
      postOpProcedure: 'Tooth #12 Endosteal Implant Body Placement',
      postOpDaysAgo: 2,
    },
    {
      id: 'rec-006',
      patientId: 'pat-106',
      patientName: 'Hannah Abbott',
      patientPhone: '+1 (555) 654-3210',
      patientEmail: 'hannah.abbott@example.com',
      insurancePayer: 'Humana Dental Complete',
      policyGroup: 'HUM-55912',
      annualMaximum: 1500,
      benefitsRemaining: 980,
      benefitExpirationDate: 'December 31',
      diagnosedProcedures: [
        {
          code: 'D2330',
          name: 'Resin Composite - 1 Surface Anterior (Aesthetic Edge)',
          tooth: 'Tooth #8 & #9 (Central Incisors)',
          fee: 450,
          estInsuranceCoverage: 360,
          patientOutofPocket: 90,
          diagnosedDate: '2026-07-29',
        },
        {
          code: 'D1110',
          name: 'Routine Prophylaxis (Adult Cleaning)',
          tooth: 'Full Mouth',
          fee: 140,
          estInsuranceCoverage: 140, // 100% preventive
          patientOutofPocket: 0,
          diagnosedDate: '2026-07-29',
        },
      ],
      totalTreatmentFee: 590,
      totalCoveredByInsurance: 500,
      totalPatientCost: 90,
      status: 'discovered',
      recoveredValue: 0,
    },
    {
      id: 'rec-007',
      patientId: 'pat-107',
      patientName: 'Sophia Martinez',
      patientPhone: '+1 (555) 789-0123',
      patientEmail: 'sophia.m@example.com',
      insurancePayer: 'Delta Dental PPO',
      policyGroup: 'GRP-99042',
      annualMaximum: 2000,
      benefitsRemaining: 1550,
      benefitExpirationDate: 'December 31',
      diagnosedProcedures: [
        {
          code: 'D7210',
          name: 'Surgical Extraction of Erupted Tooth & Bone Graft',
          tooth: 'Tooth #14 (Upper Left Molar)',
          fee: 850,
          estInsuranceCoverage: 680,
          patientOutofPocket: 170,
          diagnosedDate: '2026-08-02',
        },
      ],
      totalTreatmentFee: 850,
      totalCoveredByInsurance: 680,
      totalPatientCost: 170,
      status: 'discovered',
      recoveredValue: 0,
      postOpProcedure: 'Tooth #14 Surgical Extraction & Bone Grafting',
      postOpDaysAgo: 1,
    },
  ];

  private constructor() {}

  public static getInstance(): BenefitRecoveryService {
    if (!BenefitRecoveryService.instance) {
      BenefitRecoveryService.instance = new BenefitRecoveryService();
    }
    return BenefitRecoveryService.instance;
  }

  /**
   * Retrieves all candidate leads with unscheduled treatment and expiring benefits
   */
  public getCandidates(statusFilter?: string): BenefitRecoveryCandidate[] {
    if (statusFilter && statusFilter !== 'all') {
      return this.candidates.filter((c) => c.status === statusFilter);
    }
    return [...this.candidates];
  }

  /**
   * Scans practice records to refresh or ingest new potential revenue recovery leads
   */
  public scanPracticeLedger(): { discoveredCount: number; potentialValue: number } {
    const discovered = this.candidates.filter((c) => c.status === 'discovered');
    const potentialValue = discovered.reduce((sum, c) => sum + c.totalTreatmentFee, 0);
    return {
      discoveredCount: discovered.length,
      potentialValue,
    };
  }

  /**
   * Dispatches customized recovery outreach across SMS or WhatsApp
   */
  public dispatchCampaign(
    candidateIds: string[],
    channel: 'sms' | 'whatsapp' = 'sms',
    customTemplate?: string
  ): {
    success: boolean;
    dispatchedCount: number;
    dispatchedPatients: string[];
    sampleMessagePreview: string;
  } {
    const defaultTemplate =
      'Hi {patient_name}, Dr. Sarah Jensen\'s office here! Our records show you have ${remaining_benefits} in {insurance_payer} benefits that expire on {expiration_date}. You have an untreated {treatment_name} eligible for coverage. Can we reserve your chair this week before your benefits reset? Reply YES to book or view times: https://enamelsoft.online/portal';

    const templateToUse = customTemplate || defaultTemplate;
    const dispatchedPatients: string[] = [];

    for (const id of candidateIds) {
      const candidate = this.candidates.find((c) => c.id === id);
      if (candidate) {
        candidate.status = 'outreach_sent';
        candidate.lastOutreachChannel = channel;
        candidate.lastOutreachSentAt = new Date().toISOString();
        dispatchedPatients.push(candidate.patientName);
      }
    }

    // Generate a sample preview from the first candidate
    const firstCandidate = this.candidates.find((c) => candidateIds.includes(c.id)) || this.candidates[0];
    const treatmentSummary = firstCandidate.diagnosedProcedures.map((p) => p.name).join(' & ');
    const sampleMessage = templateToUse
      .replace('{patient_name}', firstCandidate.patientName.split(' ')[0])
      .replace('{remaining_benefits}', firstCandidate.benefitsRemaining.toLocaleString())
      .replace('{insurance_payer}', firstCandidate.insurancePayer)
      .replace('{expiration_date}', firstCandidate.benefitExpirationDate)
      .replace('{treatment_name}', treatmentSummary);

    return {
      success: true,
      dispatchedCount: dispatchedPatients.length,
      dispatchedPatients,
      sampleMessagePreview: sampleMessage,
    };
  }

  /**
   * Simulates patient interaction (replying or booking) for live demos and testing
   */
  public simulatePatientAction(
    candidateId: string,
    action: 'reply' | 'book'
  ): { success: boolean; candidate: BenefitRecoveryCandidate } {
    const candidate = this.candidates.find((c) => c.id === candidateId);
    if (!candidate) {
      throw new Error(`Candidate with id ${candidateId} not found.`);
    }

    if (action === 'reply') {
      candidate.status = 'patient_replied';
    } else if (action === 'book') {
      candidate.status = 'appointment_booked';
      candidate.bookedAppointmentSlot = 'Next Tuesday at 2:00 PM';
      candidate.recoveredValue = candidate.totalTreatmentFee;
    }

    return { success: true, candidate };
  }

  /**
   * Retrieves post-op surgical recovery candidates requiring 24-48h clinical check-ins
   */
  public getPostOpCandidates(): BenefitRecoveryCandidate[] {
    return this.candidates.filter((c) => !!c.postOpProcedure);
  }

  /**
   * Dispatches or simulates an autonomous outbound voice call for a candidate patient.
   * Utilizes LiveKit SIP trunk and Pipecat real-time voice pipeline.
   */
  public dispatchOutboundVoiceCall(
    candidateId: string,
    callType: 'benefit_recall' | 'post_op' = 'benefit_recall',
    simulationMode?: 'live' | 'voicemail' | 'patient_booked' | 'human_transfer'
  ): {
    success: boolean;
    candidate: BenefitRecoveryCandidate;
    callSession: {
      callId: string;
      candidateId: string;
      patientName: string;
      patientPhone: string;
      callType: 'benefit_recall' | 'post_op';
      status: BenefitRecoveryStatus;
      clinicalScript: string;
      voicemailScript: string;
      transferNumber: string;
      wsUrlParams: string;
    };
  } {
    const candidate = this.candidates.find((c) => c.id === candidateId);
    if (!candidate) {
      throw new Error(`Candidate with id ${candidateId} not found.`);
    }

    const leadProc = candidate.diagnosedProcedures[0] || {
      name: 'Dental Treatment',
      tooth: 'diagnosed site',
      estInsuranceCoverage: 800,
      fee: 1000,
    };

    let clinicalScript = '';
    let voicemailScript = '';

    if (callType === 'post_op') {
      const procName = candidate.postOpProcedure || leadProc.name;
      clinicalScript = `Hi ${candidate.patientName.split(' ')[0]}, this is Sarah from Dr. Michael Chen's office checking in on you following your ${procName} yesterday. Dr. Chen wanted to ensure you're comfortable. How is your soreness on a scale of 1 to 10, and are you experiencing any unusual bleeding or swelling?`;
      voicemailScript = `Hi ${candidate.patientName.split(' ')[0]}, this is Sarah from Dr. Michael Chen's office following up after your surgical appointment. Dr. Chen wanted to ensure your healing is progressing smoothly. Please remember to rest, use cold compresses if needed, and call our desk at +1 (555) 234-8891 if you have any questions or severe discomfort. Take care!`;
    } else {
      clinicalScript = `Hi ${candidate.patientName.split(' ')[0]}, this is Sarah calling from Dr. Michael Chen's office at Bay Area Family Smiles. I'm calling because your ${candidate.insurancePayer} plan has $${candidate.benefitsRemaining.toLocaleString()} in remaining benefits that will expire on ${candidate.benefitExpirationDate}. Dr. Chen diagnosed ${leadProc.name} on ${leadProc.tooth || 'your tooth'}, which your insurance covers $${leadProc.estInsuranceCoverage.toLocaleString()} towards. Can we get you scheduled this week before your benefits reset?`;
      voicemailScript = `Hi ${candidate.patientName.split(' ')[0]}, this is Sarah with Dr. Michael Chen's office at Bay Area Family Smiles. This is a courtesy notice regarding your ${candidate.insurancePayer} benefits: you have $${candidate.benefitsRemaining.toLocaleString()} expiring on December 31st eligible to cover your diagnosed dental care. Please call our front desk at +1 (555) 234-8891 or visit enamelsoft.online to lock in your appointment before the deadline. Have a wonderful day!`;
    }

    const callId = `call-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`;
    const nowIso = new Date().toISOString();

    if (simulationMode === 'voicemail') {
      candidate.status = 'voicemail_left';
      candidate.callOutcome = 'voicemail_left';
      candidate.lastOutreachChannel = 'voice_call';
      candidate.lastOutreachSentAt = nowIso;
      candidate.lastCallAt = nowIso;
      candidate.callDurationSeconds = 38;
      candidate.callTranscriptSnippet = `[Voicemail Beep Detected via AMD] -> Left HIPAA-compliant benefit expiration message: "${voicemailScript}"`;
    } else if (simulationMode === 'patient_booked') {
      candidate.status = 'appointment_booked';
      candidate.callOutcome = 'appointment_booked';
      candidate.lastOutreachChannel = 'voice_call';
      candidate.lastOutreachSentAt = nowIso;
      candidate.lastCallAt = nowIso;
      candidate.bookedAppointmentSlot = 'Next Thursday at 10:30 AM with Dr. Michael Chen';
      candidate.recoveredValue = candidate.totalTreatmentFee;
      candidate.callDurationSeconds = 85;
      candidate.callTranscriptSnippet = `Patient answered live -> Confirmed appointment for Thursday at 10:30 AM ($${candidate.totalTreatmentFee.toLocaleString()} recovered production locked)`;
    } else if (simulationMode === 'human_transfer') {
      candidate.status = 'call_transferred';
      candidate.callOutcome = 'transferred';
      candidate.lastOutreachChannel = 'voice_call';
      candidate.lastOutreachSentAt = nowIso;
      candidate.lastCallAt = nowIso;
      candidate.callDurationSeconds = 52;
      candidate.callTranscriptSnippet = `Patient requested to speak with clinic staff -> Warm transfer executed to receptionist phone line (+1-555-0199)`;
    } else {
      candidate.status = 'call_in_progress';
      candidate.lastOutreachChannel = 'voice_call';
      candidate.lastOutreachSentAt = nowIso;
      candidate.lastCallAt = nowIso;
      candidate.callDurationSeconds = 0;
      candidate.callTranscriptSnippet = `Outbound SIP call initiated via Pipecat Voice engine. Ringing patient mobile...`;
    }

    const params = new URLSearchParams({
      call_type: callType === 'post_op' ? 'outbound_post_op' : 'outbound_benefit_recall',
      candidate_id: candidate.id,
      patient_name: candidate.patientName,
      patient_phone: candidate.patientPhone,
      insurance_payer: candidate.insurancePayer,
      benefits_remaining: String(candidate.benefitsRemaining),
      procedure_name: leadProc.name,
      tooth: leadProc.tooth || '',
      est_coverage: String(leadProc.estInsuranceCoverage),
      patient_cost: String(candidate.totalPatientCost),
      post_op_proc: candidate.postOpProcedure || '',
    });

    return {
      success: true,
      candidate,
      callSession: {
        callId,
        candidateId: candidate.id,
        patientName: candidate.patientName,
        patientPhone: candidate.patientPhone,
        callType,
        status: candidate.status,
        clinicalScript,
        voicemailScript,
        transferNumber: '+1 (555) 019-9022',
        wsUrlParams: params.toString(),
      },
    };
  }

  /**
   * Updates candidate status and recovered production based on call outcome
   */
  public updateCallOutcome(
    candidateId: string,
    outcome: 'voicemail_left' | 'appointment_booked' | 'transferred' | 'completed' | 'declined',
    transcriptSnippet?: string,
    durationSeconds: number = 45,
    bookedSlot?: string
  ): { success: boolean; candidate: BenefitRecoveryCandidate } {
    const candidate = this.candidates.find((c) => c.id === candidateId);
    if (!candidate) {
      throw new Error(`Candidate with id ${candidateId} not found.`);
    }

    const nowIso = new Date().toISOString();
    candidate.lastCallAt = nowIso;
    candidate.callDurationSeconds = durationSeconds;
    candidate.lastOutreachChannel = 'voice_call';
    candidate.lastOutreachSentAt = nowIso;

    if (outcome === 'voicemail_left') {
      candidate.status = 'voicemail_left';
      candidate.callOutcome = 'voicemail_left';
      candidate.callTranscriptSnippet = transcriptSnippet || 'Left automated voicemail with expiring benefit deadline details.';
    } else if (outcome === 'appointment_booked') {
      candidate.status = 'appointment_booked';
      candidate.callOutcome = 'appointment_booked';
      candidate.bookedAppointmentSlot = bookedSlot || 'Next Thursday at 10:30 AM with Dr. Michael Chen';
      candidate.recoveredValue = candidate.totalTreatmentFee;
      candidate.callTranscriptSnippet = transcriptSnippet || `Appointment locked in for ${candidate.bookedAppointmentSlot}.`;
    } else if (outcome === 'transferred') {
      candidate.status = 'call_transferred';
      candidate.callOutcome = 'transferred';
      candidate.callTranscriptSnippet = transcriptSnippet || 'Caller requested front desk; call transferred to live receptionist.';
    } else {
      candidate.status = 'call_completed';
      candidate.callOutcome = outcome;
      candidate.callTranscriptSnippet = transcriptSnippet || 'Call completed normally.';
    }

    return { success: true, candidate };
  }

  /**
   * Dispatches batch outbound calling radar across multiple patients
   */
  public dispatchBatchOutboundVoiceCalls(
    candidateIds: string[],
    callType: 'benefit_recall' | 'post_op' = 'benefit_recall'
  ): {
    success: boolean;
    dispatchedCount: number;
    dispatchedPatients: string[];
    callType: string;
  } {
    const dispatchedPatients: string[] = [];
    const nowIso = new Date().toISOString();

    for (const id of candidateIds) {
      const candidate = this.candidates.find((c) => c.id === id);
      if (candidate) {
        candidate.status = 'call_in_progress';
        candidate.lastOutreachChannel = 'voice_call';
        candidate.lastOutreachSentAt = nowIso;
        candidate.lastCallAt = nowIso;
        dispatchedPatients.push(candidate.patientName);
      }
    }

    return {
      success: true,
      dispatchedCount: dispatchedPatients.length,
      dispatchedPatients,
      callType,
    };
  }

  /**
   * Calculates practice recovery KPIs and implementation ROI
   */
  public getMetrics(): BenefitRecoveryMetrics {
    const totalPipelineValue = this.candidates.reduce((sum, c) => sum + c.totalTreatmentFee, 0);
    const totalExpiringBenefits = this.candidates.reduce((sum, c) => sum + c.benefitsRemaining, 0);
    const recoveredProductionValue = this.candidates.reduce((sum, c) => sum + c.recoveredValue, 0);
    const bookedCount = this.candidates.filter((c) => c.status === 'appointment_booked' || c.status === 'completed').length;
    const campaignsSentCount = this.candidates.filter((c) => c.status !== 'discovered').length;
    const voiceCallsCount = this.candidates.filter((c) => c.lastOutreachChannel === 'voice_call').length;
    const voicemailsLeftCount = this.candidates.filter((c) => c.status === 'voicemail_left').length;
    const transferredCount = this.candidates.filter((c) => c.status === 'call_transferred').length;

    // Implementation fee is $1,500. Calculate ROI multiple!
    const roiMultiple = `${(recoveredProductionValue / 1500).toFixed(1)}x`;

    return {
      totalPipelineValue,
      totalExpiringBenefits,
      recoveredProductionValue,
      candidateCount: this.candidates.length,
      campaignsSentCount,
      bookedCount,
      voiceCallsCount,
      voicemailsLeftCount,
      transferredCount,
      roiMultiple,
      targetBenefitExpirationDate: 'December 31, 2026',
    };
  }
}

export const benefitRecoveryService = BenefitRecoveryService.getInstance();
