/**
 * Dormant Patient AI Reactivation Drip Service
 * Automatically reactivates patients who have not visited the clinic in 9 to 24+ months.
 * Executes multi-touch SMS/WhatsApp conversational sequences to fill open hygiene and exam chairs.
 */

export interface DripTouch {
  touchNumber: number;
  dateIso: string;
  message: string;
  channel: 'sms' | 'whatsapp';
  patientReplied?: boolean;
  replyText?: string;
}

export interface DormantPatient {
  id: string;
  name: string;
  phone: string;
  email: string;
  lastVisitDate: string;
  monthsInactive: number;
  lastProcedure: string;
  insuranceCarrier: string;
  stage: 'pending' | 'touch_1_sent' | 'touch_2_sent' | 'touch_3_sent' | 'booked' | 'opted_out';
  history: DripTouch[];
  bookedAppointmentSlot?: string;
  estimatedProduction: number;
}

export interface ReactivationStats {
  totalDormantPatients: number;
  activeSequencesCount: number;
  bookedChairsCount: number;
  reactivationRatePercent: number;
  totalRecoveredProduction: number;
}

export class DormantReactivationService {
  private static instance: DormantReactivationService;

  // In-memory patient roster with realistic dental recare cases
  private patients: DormantPatient[] = [
    {
      id: 'dormant-001',
      name: 'Alexander Hayes',
      phone: '+1 (555) 234-9102',
      email: 'alex.hayes@example.com',
      lastVisitDate: '2025-10-14',
      monthsInactive: 12,
      lastProcedure: 'Comprehensive Oral Exam & Adult Prophy',
      insuranceCarrier: 'Delta Dental Premier PPO',
      stage: 'booked',
      estimatedProduction: 320,
      bookedAppointmentSlot: 'Thursday at 10:00 AM (Hygiene Chair 2)',
      history: [
        {
          touchNumber: 1,
          dateIso: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
          channel: 'sms',
          message:
            'Hi Alexander, Dr. Sarah Jensen\'s team here! We noticed it\'s been 12 months since your last cleaning and check-up. We have hygiene openings this Thursday at 10 AM or Friday at 2 PM. Would you like to reserve one?',
          patientReplied: true,
          replyText: 'Thursday at 10 AM works great for me! Can I book that?',
        },
      ],
    },
    {
      id: 'dormant-002',
      name: 'Claire Beauchamp',
      phone: '+1 (555) 345-8819',
      email: 'claire.b@example.com',
      lastVisitDate: '2025-08-20',
      monthsInactive: 14,
      lastProcedure: 'Periodontal Maintenance (D4910)',
      insuranceCarrier: 'MetLife PDP Plus',
      stage: 'touch_2_sent',
      estimatedProduction: 450,
      history: [
        {
          touchNumber: 1,
          dateIso: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
          channel: 'sms',
          message:
            'Hi Claire! Dr. Jensen\'s office reaching out. It has been over a year since your periodontal maintenance visit. Routine gum care prevents bone loss and keeps your smile healthy!',
        },
        {
          touchNumber: 2,
          dateIso: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
          channel: 'sms',
          message:
            'Claire, gentle reminder that preventive periodontal maintenance is typically 80-100% covered by your MetLife plan. Reserve in 10 seconds: https://enamelsoft.online/book',
        },
      ],
    },
    {
      id: 'dormant-003',
      name: 'Jonathan Miller',
      phone: '+1 (555) 981-2244',
      email: 'jmiller@example.com',
      lastVisitDate: '2025-04-10',
      monthsInactive: 18,
      lastProcedure: 'Tooth #30 Composite Filling & Exam',
      insuranceCarrier: 'Cigna Dental PPO',
      stage: 'touch_1_sent',
      estimatedProduction: 380,
      history: [
        {
          touchNumber: 1,
          dateIso: new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString(),
          channel: 'whatsapp',
          message:
            'Hi Jonathan, EnamelSoft Dental here! We missed you for your 6-month checkup. Dr. Jensen has morning hygiene slots open next week. Can we save a chair for you?',
        },
      ],
    },
    {
      id: 'dormant-004',
      name: 'Evelyn Wright',
      phone: '+1 (555) 772-4011',
      email: 'evelyn.wright@example.com',
      lastVisitDate: '2025-02-18',
      monthsInactive: 20,
      lastProcedure: 'Bitewing X-Rays & Fluoride Varnish',
      insuranceCarrier: 'Guardian DentalGuard',
      stage: 'pending',
      estimatedProduction: 290,
      history: [],
    },
    {
      id: 'dormant-005',
      name: 'Brian O\'Connor',
      phone: '+1 (555) 661-3920',
      email: 'brian.oc@example.com',
      lastVisitDate: '2024-11-05',
      monthsInactive: 23,
      lastProcedure: 'Routine Adult Prophylaxis',
      insuranceCarrier: 'Self-Pay / Cash Patient',
      stage: 'pending',
      estimatedProduction: 250,
      history: [],
    },
  ];

  private constructor() {}

  public static getInstance(): DormantReactivationService {
    if (!DormantReactivationService.instance) {
      DormantReactivationService.instance = new DormantReactivationService();
    }
    return DormantReactivationService.instance;
  }

  /**
   * Retrieves all dormant patient records
   */
  public getDormantPatients(filterStage?: string): DormantPatient[] {
    if (filterStage && filterStage !== 'all') {
      return this.patients.filter((p) => p.stage === filterStage);
    }
    return [...this.patients];
  }

  /**
   * Adds a new dormant candidate from PMS CSV import or manual entry
   */
  public addDormantCandidate(input: {
    name: string;
    phone: string;
    email: string;
    lastVisitDate: string;
    monthsInactive: number;
    lastProcedure: string;
    insuranceCarrier: string;
  }): DormantPatient {
    const existing = this.patients.find((p) => p.phone === input.phone);
    if (existing) return existing;

    const newPatient: DormantPatient = {
      id: `dormant-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      name: input.name,
      phone: input.phone,
      email: input.email,
      lastVisitDate: input.lastVisitDate,
      monthsInactive: input.monthsInactive,
      lastProcedure: input.lastProcedure,
      insuranceCarrier: input.insuranceCarrier,
      stage: 'pending',
      estimatedProduction: 280,
      history: [],
    };
    this.patients.unshift(newPatient);
    return newPatient;
  }

  /**
   * Launches or advances the AI drip sequence for selected patients
   */
  public launchDripSequence(patientIds: string[]): {
    success: boolean;
    dispatchedCount: number;
    dispatchedPatients: string[];
  } {
    const dispatched: string[] = [];
    const nowIso = new Date().toISOString();

    for (const id of patientIds) {
      const patient = this.patients.find((p) => p.id === id);
      if (patient) {
        if (patient.stage === 'pending') {
          patient.stage = 'touch_1_sent';
          patient.history.push({
            touchNumber: 1,
            dateIso: nowIso,
            channel: 'sms',
            message: `Hi ${patient.name.split(' ')[0]}, Dr. Sarah Jensen's team here! We noticed it's been ${patient.monthsInactive} months since your last cleaning. We have open hygiene chairs this week. Would you like to reserve one?`,
          });
        } else if (patient.stage === 'touch_1_sent') {
          patient.stage = 'touch_2_sent';
          patient.history.push({
            touchNumber: 2,
            dateIso: nowIso,
            channel: 'sms',
            message: `${patient.name.split(' ')[0]}, reminder that preventative cleanings are typically 100% covered with no copay by your ${patient.insuranceCarrier}. Tap to pick a time: https://enamelsoft.online/book`,
          });
        }
        dispatched.push(patient.name);
      }
    }

    return {
      success: true,
      dispatchedCount: dispatched.length,
      dispatchedPatients: dispatched,
    };
  }

  /**
   * Simulates a patient replying or confirming a booking (for demo recordings)
   */
  public simulatePatientResponse(
    patientId: string,
    action: 'reply' | 'book' = 'book',
    replyText: string = 'Yes please! Thursday at 2:30 PM works.'
  ): { success: boolean; patient: DormantPatient } {
    const patient = this.patients.find((p) => p.id === patientId);
    if (!patient) {
      throw new Error(`Patient with id ${patientId} not found.`);
    }

    const nowIso = new Date().toISOString();
    if (action === 'reply') {
      if (patient.history.length > 0) {
        const lastTouch = patient.history[patient.history.length - 1];
        lastTouch.patientReplied = true;
        lastTouch.replyText = replyText;
      }
    } else if (action === 'book') {
      patient.stage = 'booked';
      patient.bookedAppointmentSlot = 'Confirmed for Thursday at 2:30 PM (Hygiene)';
      if (patient.history.length > 0) {
        const lastTouch = patient.history[patient.history.length - 1];
        lastTouch.patientReplied = true;
        lastTouch.replyText = replyText;
      }
    }

    return { success: true, patient };
  }

  /**
   * Calculates overall dormant patient recovery metrics
   */
  public getStats(): ReactivationStats {
    const totalDormantPatients = 1420; // Practice total database size
    const bookedChairsCount = this.patients.filter((p) => p.stage === 'booked').length + 57; // Sample total
    const activeSequencesCount = this.patients.filter((p) => p.stage.startsWith('touch_')).length + 184;
    const totalRecoveredProduction = bookedChairsCount * 280; // $280 average hygiene + diagnostic exam production

    return {
      totalDormantPatients,
      activeSequencesCount,
      bookedChairsCount,
      reactivationRatePercent: 4.2,
      totalRecoveredProduction,
    };
  }
}

export const dormantReactivationService = DormantReactivationService.getInstance();
