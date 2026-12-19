/**
 * High-Ticket Dental Lead Qualification & Objection Playbook Service
 * Inspired by AI Sales Team Architecture (https://github.com/...)
 *
 * Implements BANT + MEDDIC scoring for high-ticket dental procedures
 * (Implants, All-on-4, Porcelain Veneers, Clear Aligners, Full Mouth Rehab)
 * and equips clinics with the LAER Objection Handling Playbook.
 */

export interface BantScores {
  budget: number; // 0 - 25
  authority: number; // 0 - 25
  need: number; // 0 - 25
  timeline: number; // 0 - 25
  totalScore: number; // 0 - 100
  tier: 'High-Priority Diamond' | 'Qualified Gold' | 'Nurture Silver' | 'Unqualified';
  summary: string;
}

export interface DentalObjectionResponse {
  objectionCategory: 'price' | 'insurance_gap' | 'fear_pain' | 'spouse_consult' | 'timing_delay';
  patientQuote: string;
  laerBreakdown: {
    listen: string;
    acknowledge: string;
    explore: string;
    respond: string;
  };
  suggestedSmsMessage: string;
}

export class LeadQualificationService {
  private static instance: LeadQualificationService;

  private constructor() {}

  public static getInstance(): LeadQualificationService {
    if (!LeadQualificationService.instance) {
      LeadQualificationService.instance = new LeadQualificationService();
    }
    return LeadQualificationService.instance;
  }

  /**
   * Evaluates BANT signals from patient inquiry
   */
  public evaluateBant(signals: {
    treatment: string;
    hasInsuranceOrFinancing?: boolean;
    isSelfDecisionMaker?: boolean;
    urgencyStatement?: string;
    hasActiveSymptomsOrLifeEvent?: boolean;
    targetBookingDays?: number;
  }): BantScores {
    let budget = 10;
    if (signals.hasInsuranceOrFinancing) budget += 12;
    if (signals.treatment.toLowerCase().includes('implant') || signals.treatment.toLowerCase().includes('veneer')) {
      budget += 3;
    }
    budget = Math.min(25, budget);

    let authority = signals.isSelfDecisionMaker ? 25 : 12;

    let need = 12;
    if (signals.hasActiveSymptomsOrLifeEvent) need += 10;
    if (signals.urgencyStatement && signals.urgencyStatement.length > 10) need += 3;
    need = Math.min(25, need);

    let timeline = 10;
    const days = signals.targetBookingDays ?? 14;
    if (days <= 7) timeline = 25;
    else if (days <= 21) timeline = 20;
    else if (days <= 45) timeline = 14;
    else timeline = 8;

    const total = budget + authority + need + timeline;

    let tier: BantScores['tier'] = 'Nurture Silver';
    if (total >= 80) tier = 'High-Priority Diamond';
    else if (total >= 65) tier = 'Qualified Gold';
    else if (total < 45) tier = 'Unqualified';

    return {
      budget,
      authority,
      need,
      timeline,
      totalScore: total,
      tier,
      summary: `Lead scored ${total}/100 for ${signals.treatment}. Priority: ${tier}.`,
    };
  }

  /**
   * Generates a LAER dental objection handling response
   */
  public getObjectionRebuttal(
    category: DentalObjectionResponse['objectionCategory'],
    patientName = 'Valued Patient',
    doctorName = 'Dr. Sarah Jensen, DDS'
  ): DentalObjectionResponse {
    switch (category) {
      case 'price':
        return {
          objectionCategory: 'price',
          patientQuote: '"That\'s too expensive / I can\'t afford that right now."',
          laerBreakdown: {
            listen: 'Patient feels overwhelmed by lump-sum pricing and lacks financing visibility.',
            acknowledge: 'Validate that investing in a smile is a major personal commitment.',
            explore: 'Ask if predictable monthly payments (e.g. $129/mo) would fit their comfort level.',
            respond: 'Introduce 0% APR split financing (Sunbit / CareCredit) with soft credit check.',
          },
          suggestedSmsMessage:
            `Hi ${patientName}, ${doctorName}'s front desk here! We completely understand — dental care should never strain your monthly budget. ` +
            `Most of our patients choose our zero-interest financing through Sunbit or CareCredit, which breaks this down into around $119/month with 90% instant approval and no hard credit inquiry. ` +
            `Would you like us to send you a 60-second pre-qualification link?`,
        };

      case 'insurance_gap':
        return {
          objectionCategory: 'insurance_gap',
          patientQuote: '"My dental insurance said they won\'t cover cosmetic veneers or implants."',
          laerBreakdown: {
            listen: 'Patient mistakenly equates insurance non-coverage with inability to receive treatment.',
            acknowledge: 'Acknowledge that insurance carriers categorize modern restorations as elective.',
            explore: 'Review whether preparatory steps (3D CBCT, bone grafts, tooth removal) can be billed.',
            respond: 'Explain how our billing team maximizes medical cross-coding and dental benefits.',
          },
          suggestedSmsMessage:
            `Hi ${patientName}, great question! Dental insurance plans often classify implants as elective, ` +
            `but our billing coordinator frequently cross-codes the diagnostic 3D imaging and preparatory care to maximize your annual benefits. ` +
            `Dr. Jensen also offers a complimentary 3D consultation so we can show you exact out-of-pocket numbers before making any decisions. Can we reserve Friday at 2 PM for your scan?`,
        };

      case 'fear_pain':
        return {
          objectionCategory: 'fear_pain',
          patientQuote: '"I\'m terrified of the dental drill and having painful injections."',
          laerBreakdown: {
            listen: 'Severe dental phobia rooted in past traumatic dental experiences.',
            acknowledge: 'Reassure them with genuine warmth; normalize dental anxiety.',
            explore: 'Ask if nitrous oxide (laughing gas) or gentle topical gel would bring peace of mind.',
            respond: 'Detail our pain-free comfort protocols and patient-controlled pacing.',
          },
          suggestedSmsMessage:
            `Hi ${patientName}, thank you so much for sharing that with us. You are not alone at all — over half of our patients come to us with dental anxiety. ` +
            `Dr. Jensen specializes in gentle dentistry: we use profound topical numbing gel, offer warm blankets and nitrous oxide (laughing gas), and YOU are always in control — if you raise your hand, we pause immediately. ` +
            `Would you like to just stop by for a 15-minute coffee chat with Dr. Jensen without any dental tools touched?`,
        };

      case 'spouse_consult':
        return {
          objectionCategory: 'spouse_consult',
          patientQuote: '"I need to talk this over with my husband/wife first."',
          laerBreakdown: {
            listen: 'Joint financial decision maker needs visual proof of ROI.',
            acknowledge: 'Respect their decision-making process completely.',
            explore: 'Ask what questions their partner might have regarding aesthetics or durability.',
            respond: 'Provide a digital 3D smile simulation and written estimate for them to review together.',
          },
          suggestedSmsMessage:
            `Hi ${patientName}, of course! It’s wonderful to review this together. ` +
            `We’ve generated a digital 3D Smile Simulation package with before-and-after renderings and clear financial options you can share with your spouse tonight. ` +
            `Here is your secure preview link: https://enamelsoft.online/portal/simulations/${patientName.toLowerCase().replace(/\s+/g, '-')}`,
        };

      case 'timing_delay':
        return {
          objectionCategory: 'timing_delay',
          patientQuote: '"I think I\'ll just wait a few months or until next year."',
          laerBreakdown: {
            listen: 'Lack of perceived urgency or fear of making a decision.',
            acknowledge: 'Acknowledge their busy schedule.',
            explore: 'Check if delay will cause additional bone loss, decay, or loss of year-end benefits.',
            respond: 'Highlight that waiting risks losing current year insurance maximums.',
          },
          suggestedSmsMessage:
            `Hi ${patientName}, we completely respect your timing! Just a gentle note that your current dental insurance benefits reset on December 31st — ` +
            `meaning any unused annual maximum disappears rather than rolling over. ` +
            `If you'd like to use this year's remaining allowance before it expires, Dr. Jensen can hold a provisional slot for you. Let us know!`,
        };
    }
  }
}

export const leadQualificationService = LeadQualificationService.getInstance();
