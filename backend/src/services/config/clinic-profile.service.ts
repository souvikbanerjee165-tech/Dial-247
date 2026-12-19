import fs from 'node:fs';
import path from 'node:path';
import { getRequestClinicId } from '../../middleware/tenant.middleware.js';
import {
  decryptRecordPaths,
  encryptRecordPaths,
  PhiStorePathConfig,
} from '../security/phi-store-crypto.helper.js';

export interface ClinicProvider {
  id: string;
  name: string;
  title: string;
  credentials: string; // e.g. 'DDS', 'DMD', 'RDH'
  photoUrl: string;
  bio: string;
  npiNumber?: string;
  active: boolean;
}

export interface ClinicOperatory {
  id: string;
  name: string;
  roomNumber: string;
  specialty: string;
  active: boolean;
}

export interface ClinicColors {
  primary: string;       // e.g. '#2563eb'
  secondary: string;     // e.g. '#0891b2'
  accent: string;        // e.g. '#10b981'
  brandDark: string;     // e.g. '#0f172a'
}

export interface ClinicContact {
  address: string;
  city: string;
  state: string;
  zip: string;
  phone: string;
  email: string;
  googlePlaceId?: string;
  googleReviewUrl?: string;
  emergencyPhone?: string;
}

export interface ClinicTelephony {
  provider: 'telnyx' | 'twilio';
  accountSid: string;
  authToken: string;
  fromPhoneNumber: string;
  messagingProfileId?: string;
}

export interface ClinicBillingConfig {
  stripeAccountId?: string;
  stripePublishableKey?: string;
  stripeSecretKey?: string;
  stripeWebhookSecret?: string;
  currency: string;
}

const CLINIC_PROFILE_SECRET_CONFIG: PhiStorePathConfig<ClinicProfileConfig> = {
  storeName: 'clinics_registry',
  getScope: (c) => c.clinicId || 'default',
  paths: [
    'telephony.accountSid',
    'telephony.authToken',
    'billing.stripeAccountId',
    'billing.stripeSecretKey',
    'billing.stripeWebhookSecret',
  ],
};

export interface ClinicServiceFee {
  name: string;
  price: string;
  notes?: string;
}

export interface ClinicAiSettings {
  assistantName: string;          // e.g. 'Ava'
  voice: string;                  // Kokoro voice id, e.g. 'af_sarah'
  timezone: string;               // IANA tz, e.g. 'America/New_York'
  appointmentLengthMin: number;   // default slot length
  acceptedInsurances: string[];
  financingOptions: string[];
  feeSchedule: ClinicServiceFee[];
  emergencyPolicy: string;
  languages: string[];
  extraInstructions?: string;     // free-text notes from the clinic owner
}

export interface ClinicProfileConfig {
  clinicId: string;
  slug?: string;
  name: string;
  legalBusinessName: string;
  tagline: string;
  logoUrl: string;
  faviconUrl: string;
  colors: ClinicColors;
  contact: ClinicContact;
  providers: ClinicProvider[];
  operatories: ClinicOperatory[];
  telephony: ClinicTelephony;
  billing: ClinicBillingConfig;
  businessHours: Record<string, { open: string; close: string; isClosed: boolean }>;
  ai: ClinicAiSettings;
  onboardingStatus: 'configured' | 'pending';
  lastUpdatedIso: string;
}

const DAY_ORDER = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

function to12h(hhmm: string): string {
  const [hRaw, m] = hhmm.split(':').map(Number);
  const suffix = hRaw >= 12 ? 'PM' : 'AM';
  const h = hRaw % 12 === 0 ? 12 : hRaw % 12;
  return m ? `${h}:${String(m).padStart(2, '0')} ${suffix}` : `${h} ${suffix}`;
}

export const DEFAULT_AI_SETTINGS: ClinicAiSettings = {
  assistantName: 'Ava',
  voice: 'af_sarah',
  timezone: 'America/New_York',
  appointmentLengthMin: 60,
  acceptedInsurances: ['Delta Dental', 'MetLife', 'Cigna', 'Aetna', 'Guardian'],
  financingOptions: ['CareCredit', 'Cherry', 'Sunbit'],
  feeSchedule: [
    { name: 'New patient exam, cleaning & X-rays', price: '$95', notes: 'often $0 with PPO insurance' },
    { name: 'Emergency exam & same-day pain relief', price: '$95' },
    { name: 'In-office teeth whitening', price: '$350' },
    { name: 'Porcelain veneers', price: 'from $850 per tooth' },
    { name: 'Single dental implant with crown', price: 'from $2,800', notes: 'financing from about $120/month' },
    { name: 'Clear aligners', price: 'from $3,100', notes: 'financing from about $135/month' },
  ],
  emergencyPolicy: 'Same-day urgent pain relief guaranteed during business hours. Severe airway-compromising swelling or uncontrolled bleeding is directed to 911 / the nearest emergency department.',
  languages: ['en', 'es'],
};

const DATA_DIR = path.resolve(process.cwd(), 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'clinic-profile.json');
const CLINICS_FILE = path.join(DATA_DIR, 'clinics-registry.json');

export class ClinicProfileService {
  private static instance: ClinicProfileService;
  private currentConfig!: ClinicProfileConfig;
  private clinicsMap: Map<string, ClinicProfileConfig> = new Map();

  private constructor() {
    this.ensureDataDir();
    this.loadAllClinics();
  }

  public static getInstance(): ClinicProfileService {
    if (!ClinicProfileService.instance) {
      ClinicProfileService.instance = new ClinicProfileService();
    }
    return ClinicProfileService.instance;
  }

  private ensureDataDir(): void {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
    } catch {}
  }

  public getSeedClinics(): ClinicProfileConfig[] {
    const baseApex = this.getDefaultApexClinic();
    const baySmiles: ClinicProfileConfig = {
      ...baseApex,
      clinicId: 'clinic_bay_smiles',
      slug: 'bay-smiles',
      name: 'Bay Area Family & Cosmetic Smiles',
      legalBusinessName: 'Bay Area Smiles Dental Group, PC',
      tagline: 'Gentle, Compassionate Family & Implant Dentistry in San Francisco',
      logoUrl: '/images/dentist_doctor.jpg',
      colors: {
        primary: '#0F766E', // Deep Teal
        secondary: '#0891B2',
        accent: '#B8892B',  // Gold
        brandDark: '#0B0F14',
      },
      contact: {
        ...baseApex.contact,
        address: '450 Sutter St, Suite 1200',
        city: 'San Francisco',
        state: 'CA',
        zip: '94108',
        phone: '+1 (415) 555-0192',
        email: 'hello@baysmilesdental.com',
      },
      providers: [
        {
          id: 'prov-bay-01',
          name: 'Dr. Michael Chen',
          title: 'Lead Family Dentist & Implantologist',
          credentials: 'DDS, ICOI Fellow',
          photoUrl: 'https://images.unsplash.com/photo-1622253692010-333f2da6031d?w=200&auto=format&fit=crop&q=80',
          bio: 'UCSF School of Dentistry graduate dedicated to pain-free modern dental care and digital smile makeovers.',
          active: true,
        },
      ],
      ai: {
        ...DEFAULT_AI_SETTINGS,
        assistantName: 'Chloe',
        voice: 'af_nicole',
        timezone: 'America/Los_Angeles',
      },
      lastUpdatedIso: new Date().toISOString(),
    };

    const austinPediatric: ClinicProfileConfig = {
      ...baseApex,
      clinicId: 'clinic_austin_kids',
      slug: 'austin-pediatric',
      name: 'Austin Pediatric & Orthodontic Dental Care',
      legalBusinessName: 'Austin Smiles for Kids, LLC',
      tagline: 'Fun, Fear-Free Pediatric Dentistry & Clear Aligners in Austin',
      logoUrl: '/images/dentist_doctor.jpg',
      colors: {
        primary: '#2563EB',
        secondary: '#38BDF8',
        accent: '#F59E0B',
        brandDark: '#0F172A',
      },
      contact: {
        ...baseApex.contact,
        address: '1100 S Congress Ave, Suite 300',
        city: 'Austin',
        state: 'TX',
        zip: '78704',
        phone: '+1 (512) 555-0144',
        email: 'care@austinkidsdental.com',
      },
      providers: [
        {
          id: 'prov-tx-01',
          name: 'Dr. Emily Rodriguez',
          title: 'Board-Certified Pediatric Dentist',
          credentials: 'DDS, MS',
          photoUrl: '/images/dentist_doctor.jpg',
          bio: 'UT Health San Antonio graduate specializing in calming anxious young patients and early orthodontic interceptive care.',
          active: true,
        },
      ],
      ai: {
        ...DEFAULT_AI_SETTINGS,
        assistantName: 'Maya',
        voice: 'af_sarah',
        timezone: 'America/Chicago',
      },
      lastUpdatedIso: new Date().toISOString(),
    };

    const denverSmiles: ClinicProfileConfig = {
      ...baseApex,
      clinicId: 'clinic_denver_smiles',
      slug: 'denver-smiles-aesthetics',
      name: 'Denver Smiles & Implant Aesthetics',
      legalBusinessName: 'Denver Luxury Dental Studio, PLLC',
      tagline: 'High-Altitude Cosmetic Veneers, Full-Arch Implants & Sedation Dentistry in Denver',
      logoUrl: '/images/dentist_doctor.jpg',
      colors: {
        primary: '#4F46E5',
        secondary: '#06B6D4',
        accent: '#10B981',
        brandDark: '#090D16',
      },
      contact: {
        ...baseApex.contact,
        address: '1700 Lincoln St, Suite 2400',
        city: 'Denver',
        state: 'CO',
        zip: '80203',
        phone: '+1 (303) 555-0188',
        email: 'concierge@denversmiles.com',
      },
      providers: [
        {
          id: 'prov-co-01',
          name: 'Dr. Elena Rostova',
          title: 'Director of Prosthodontics & Facial Aesthetics',
          credentials: 'DMD, FACP',
          photoUrl: '/images/dentist_doctor.jpg',
          bio: 'Columbia University College of Dental Medicine alumna specializing in handcrafted porcelain veneers and digital full-mouth rehabilitation.',
          active: true,
        },
      ],
      ai: {
        ...DEFAULT_AI_SETTINGS,
        assistantName: 'Aria',
        voice: 'af_bella',
        timezone: 'America/Denver',
      },
      lastUpdatedIso: new Date().toISOString(),
    };

    return [baseApex, baySmiles, austinPediatric, denverSmiles];
  }

  private getDefaultApexClinic(): ClinicProfileConfig {
    return {
      clinicId: 'clinic_apex_01',
      slug: 'enamelsoft-dental',
      name: 'EnamelSoft Dental & Aesthetics',
      legalBusinessName: 'EnamelSoft Dental Partners, LLC',
      tagline: 'Modern, Gentle & Tech-Forward Dentistry in Manhattan',
      logoUrl: '/images/dentist_doctor.jpg',
      faviconUrl: '/favicon.ico',
      colors: {
        primary: '#2563eb',     // Royal Blue
        secondary: '#0891b2',   // Cyan
        accent: '#10b981',      // Emerald
        brandDark: '#0b1120',   // Midnight Slate
      },
      contact: {
        address: '450 Lexington Ave, Suite 800',
        city: 'New York',
        state: 'NY',
        zip: '10017',
        phone: '+1 (555) 234-5678',
        email: 'appointments@enamelsoft.online',
        googlePlaceId: 'ChIJ4zY1X-BZwokRFmycw8',
        googleReviewUrl: 'https://g.page/r/enamelsoft-dental/review',
        emergencyPhone: '+1 (555) 234-9911',
      },
      providers: [
        {
          id: 'prov-01',
          name: 'Dr. Sarah Jensen',
          title: 'Lead Cosmetic & Restorative Dentist',
          credentials: 'DDS, FAGD',
          photoUrl: '/images/dentist_doctor.jpg',
          bio: 'Columbia University School of Dental Medicine graduate with 12+ years specializing in aesthetic smile design and pain-free restorative care.',
          npiNumber: '1982736450',
          active: true,
        },
        {
          id: 'prov-02',
          name: 'Dr. Marcus Vance',
          title: 'Oral & Maxillofacial Surgeon',
          credentials: 'DMD, MD',
          photoUrl: 'https://images.unsplash.com/photo-1622253692010-333f2da6031d?w=200&auto=format&fit=crop&q=80',
          bio: 'Dual-degree surgeon with fellowship training in complex implants, bone grafting, and gentle sedation procedures.',
          npiNumber: '1249876531',
          active: true,
        },
      ],
      operatories: [
        { id: 'op-01', name: 'Operatory 1', roomNumber: 'Room 101', specialty: 'Hygiene & Cleanings', active: true },
        { id: 'op-02', name: 'Operatory 2', roomNumber: 'Room 102', specialty: 'Restorative & Endodontics', active: true },
        { id: 'op-03', name: 'Operatory 3', roomNumber: 'Room 103', specialty: 'Aesthetic Laser & Surgical Suite', active: true },
        { id: 'op-04', name: 'Operatory 4', roomNumber: 'Room 104', specialty: 'Emergency & Consultation', active: true },
      ],
      telephony: {
        provider: 'telnyx',
        accountSid: 'KEY0184A918B744_DEMO',
        authToken: 'c8f041b3d76e4811a221f7e',
        fromPhoneNumber: '+18005550199',
        messagingProfileId: 'msg_prof_4981a',
      },
      billing: {
        stripeAccountId: 'acct_1NvDentalEnamelDemo',
        stripePublishableKey: 'pk_live_51NvDentalDemoKey99',
        currency: 'USD',
      },
      businessHours: {
        monday: { open: '08:00', close: '18:00', isClosed: false },
        tuesday: { open: '08:00', close: '18:00', isClosed: false },
        wednesday: { open: '08:00', close: '18:00', isClosed: false },
        thursday: { open: '08:00', close: '19:00', isClosed: false },
        friday: { open: '08:00', close: '16:00', isClosed: false },
        saturday: { open: '09:00', close: '14:00', isClosed: false },
        sunday: { open: '00:00', close: '00:00', isClosed: true },
      },
      ai: { ...DEFAULT_AI_SETTINGS },
      onboardingStatus: 'configured',
      lastUpdatedIso: new Date().toISOString(),
    };
  }

  private loadAllClinics(): void {
    try {
      if (fs.existsSync(CLINICS_FILE)) {
        const raw = fs.readFileSync(CLINICS_FILE, 'utf8');
        const list: ClinicProfileConfig[] = JSON.parse(raw);
        if (Array.isArray(list) && list.length > 0) {
          this.clinicsMap.clear();
          let migratedPlaintext = false;
          for (const rawClinic of list) {
            const merged = { ...this.getDefaultApexClinic(), ...rawClinic };
            const { value: decrypted, hadPlaintext } = decryptRecordPaths(
              merged,
              CLINIC_PROFILE_SECRET_CONFIG,
              merged.clinicId
            );
            if (hadPlaintext) migratedPlaintext = true;
            this.clinicsMap.set(decrypted.clinicId, decrypted);
          }
          const primary = list[0];
          this.currentConfig = this.clinicsMap.get(primary.clinicId)!;
          if (migratedPlaintext) {
            this.saveAllClinics();
          }
          return;
        }
      }
    } catch {}

    // Initialize with default seeds
    const seeds = this.getSeedClinics();
    this.clinicsMap.clear();
    for (const c of seeds) {
      this.clinicsMap.set(c.clinicId, c);
    }
    this.currentConfig = seeds[0];
    this.saveAllClinics();
  }

  private saveAllClinics(): void {
    try {
      this.ensureDataDir();
      const list = Array.from(this.clinicsMap.values()).map((c) =>
        encryptRecordPaths(c, CLINIC_PROFILE_SECRET_CONFIG, c.clinicId)
      );
      const encryptedCurrent = encryptRecordPaths(
        this.currentConfig,
        CLINIC_PROFILE_SECRET_CONFIG,
        this.currentConfig.clinicId
      );
      const tmpClinics = `${CLINICS_FILE}.tmp`;
      const tmpConfig = `${CONFIG_FILE}.tmp`;
      fs.writeFileSync(tmpClinics, JSON.stringify(list, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpClinics, CLINICS_FILE);
      fs.writeFileSync(tmpConfig, JSON.stringify(encryptedCurrent, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpConfig, CONFIG_FILE);
    } catch (err) {
      console.error('[ClinicProfileService] Failed saving clinics registry:', err);
    }
  }

  public listClinics(): { id: string; slug?: string; name: string; city: string; state: string; phone: string; doctor: string }[] {
    return Array.from(this.clinicsMap.values()).map((c) => ({
      id: c.clinicId,
      slug: c.slug,
      name: c.name,
      city: c.contact.city,
      state: c.contact.state,
      phone: c.contact.phone,
      doctor: (c.providers.find((p) => p.active) || c.providers[0])?.name || 'Lead Dentist',
    }));
  }

  public getClinicById(clinicIdOrSlug: string): ClinicProfileConfig | undefined {
    if (!clinicIdOrSlug) return this.currentConfig;
    const normalized = clinicIdOrSlug.trim();
    if (this.clinicsMap.has(normalized)) {
      return this.clinicsMap.get(normalized);
    }
    const lower = normalized.toLowerCase();
    const aliasMap: Record<string, string> = {
      'enamelsoft-manhattan': 'clinic_apex_01',
      'apex-manhattan': 'clinic_apex_01',
      'apex-dental': 'clinic_apex_01',
      'clinic_apex_ny': 'clinic_apex_01',
      'bay-area-smiles': 'clinic_bay_smiles',
      'clinic_bay_area_sf': 'clinic_bay_smiles',
      'austin-pediatric-ortho': 'clinic_austin_kids',
      'clinic_austin_tx': 'clinic_austin_kids',
      'denver-smiles': 'clinic_denver_smiles',
    };
    if (aliasMap[lower] && this.clinicsMap.has(aliasMap[lower])) {
      return this.clinicsMap.get(aliasMap[lower]);
    }
    const digitsOnly = normalized.replace(/\D/g, '');
    // Match by slug, clinicId, clinic name, or phone number
    for (const c of this.clinicsMap.values()) {
      if (
        c.slug?.toLowerCase() === lower ||
        c.clinicId.toLowerCase() === lower ||
        c.name.toLowerCase() === lower ||
        (digitsOnly.length >= 10 &&
          (c.contact.phone.replace(/\D/g, '').endsWith(digitsOnly.slice(-10)) ||
            c.telephony.fromPhoneNumber.replace(/\D/g, '').endsWith(digitsOnly.slice(-10))))
      ) {
        return c;
      }
    }
    return undefined;
  }

  public switchActiveClinic(clinicIdOrSlug: string): ClinicProfileConfig {
    const found = this.getClinicById(clinicIdOrSlug);
    if (!found) {
      throw new Error(`Clinic not found with identifier: ${clinicIdOrSlug}`);
    }
    this.currentConfig = found;
    this.saveAllClinics();
    return this.currentConfig;
  }

  public getConfig(clinicId?: string): ClinicProfileConfig {
    return this.getProfile(clinicId);
  }

  public getProfile(clinicId?: string): ClinicProfileConfig {
    const effectiveId = clinicId || getRequestClinicId();
    if (effectiveId) {
      const match = this.getClinicById(effectiveId);
      if (match) return match;
    }
    return this.currentConfig;
  }

  public updateConfig(partial: Partial<ClinicProfileConfig>, targetClinicId?: string): ClinicProfileConfig {
    const targetId = targetClinicId || partial.clinicId || this.currentConfig.clinicId;
    const base = this.clinicsMap.get(targetId) || this.currentConfig;

    const updated: ClinicProfileConfig = {
      ...base,
      ...partial,
      colors: {
        ...base.colors,
        ...(partial.colors || {}),
      },
      contact: {
        ...base.contact,
        ...(partial.contact || {}),
      },
      telephony: {
        ...base.telephony,
        ...(partial.telephony || {}),
      },
      billing: {
        ...base.billing,
        ...(partial.billing || {}),
      },
      businessHours: {
        ...base.businessHours,
        ...(partial.businessHours || {}),
      },
      ai: {
        ...base.ai,
        ...(partial.ai || {}),
      },
      lastUpdatedIso: new Date().toISOString(),
    };

    if (partial.providers) updated.providers = partial.providers;
    if (partial.operatories) updated.operatories = partial.operatories;

    this.clinicsMap.set(targetId, updated);
    if (targetId === this.currentConfig.clinicId) {
      this.currentConfig = updated;
    }
    this.saveAllClinics();
    return updated;
  }

  public updateProfile(partial: Partial<ClinicProfileConfig>, targetClinicId?: string): ClinicProfileConfig {
    return this.updateConfig(partial, targetClinicId);
  }

  /**
   * 1-Click Prospect Clinic Creator for Zoom Sales Demos
   * Immediately clones a clean, dedicated clinic tenant with the prospect's real name, doctor, and city
   */
  public createProspectClinic(params: {
    name: string;
    doctorName?: string;
    city?: string;
    state?: string;
    phone?: string;
    address?: string;
    tagline?: string;
    assistantName?: string;
    services?: { name: string; price: string }[];
  }): ClinicProfileConfig {
    const slug =
      params.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || `clinic-${Date.now()}`;
    const clinicId = `prospect_${slug}_${Math.random().toString(36).substring(2, 6)}`;
    const base = this.getDefaultApexClinic();

    const leadDoctor = params.doctorName || 'Lead Dentist, DDS';
    const newClinic: ClinicProfileConfig = {
      ...base,
      clinicId,
      slug,
      name: params.name,
      legalBusinessName: `${params.name}, LLC`,
      tagline: params.tagline || `Compassionate, Modern & 24/7 AI-Coordinated Dentistry in ${params.city || 'your area'}`,
      contact: {
        ...base.contact,
        address: params.address || '100 Medical Center Blvd',
        city: params.city || 'Dallas',
        state: params.state || 'TX',
        phone: params.phone || '+1 (555) 019-2834',
        email: `frontdesk@${slug}.com`,
      },
      providers: [
        {
          id: `prov-${clinicId}`,
          name: leadDoctor,
          title: 'Lead Dentist & Practice Owner',
          credentials: 'DDS',
          photoUrl: 'https://images.unsplash.com/photo-1622253692010-333f2da6031d?w=200&auto=format&fit=crop&q=80',
          bio: 'Comprehensive family, cosmetic, and emergency dental care.',
          active: true,
        },
      ],
      ai: {
        ...base.ai,
        assistantName: params.assistantName || 'Ava',
        feeSchedule: params.services || base.ai.feeSchedule,
      },
      lastUpdatedIso: new Date().toISOString(),
    };

    this.clinicsMap.set(clinicId, newClinic);
    this.saveAllClinics();
    return newClinic;
  }

  /* ------------------------------------------------------------------ */
  /* Patient-facing helpers (used by AI prompt, phone, SMS, chat widget) */
  /* ------------------------------------------------------------------ */

  public getLeadDoctorName(clinicId?: string): string {
    const profile = this.getProfile(clinicId);
    const lead = profile.providers.find((p) => p.active) || profile.providers[0];
    return lead?.name || 'our dentist';
  }

  public getAddressText(clinicId?: string): string {
    const profile = this.getProfile(clinicId);
    const c = profile.contact;
    return [c.address, c.city, [c.state, c.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  }

  public getHoursText(clinicId?: string): string {
    const profile = this.getProfile(clinicId);
    const hours = profile.businessHours;
    return DAY_ORDER.map((d) => {
      const h = hours[d];
      const label = d.charAt(0).toUpperCase() + d.slice(1, 3);
      if (!h || h.isClosed) return `${label}: closed`;
      return `${label}: ${to12h(h.open)}–${to12h(h.close)}`;
    }).join('; ');
  }

  /** Public, non-secret subset safe to expose to the website widget */
  public getPublicProfile(clinicId?: string) {
    const c = this.getProfile(clinicId);
    const activeDoc = c.providers.find((p) => p.active) || c.providers[0];
    return {
      clinicId: c.clinicId,
      slug: c.slug,
      name: c.name,
      tagline: c.tagline,
      logoUrl: c.logoUrl,
      colors: c.colors,
      phone: c.contact.phone,
      email: c.contact.email,
      city: c.contact.city,
      state: c.contact.state,
      address: this.getAddressText(c.clinicId),
      hoursText: this.getHoursText(c.clinicId),
      leadDoctor: this.getLeadDoctorName(c.clinicId),
      leadDoctorTitle: activeDoc?.title || 'Lead Cosmetic & Restorative Dentist',
      leadDoctorCredentials: activeDoc?.credentials || 'DDS',
      leadDoctorBio: activeDoc?.bio || '',
      leadDoctorPhotoUrl: activeDoc?.photoUrl || '',
      assistantName: c.ai.assistantName,
      voice: c.ai.voice,
      timezone: c.ai.timezone,
      serviceFees: c.ai.feeSchedule,
      acceptedInsurances: c.ai.acceptedInsurances,
    };
  }

  public resetToDefault(): ClinicProfileConfig {
    const seeds = this.getSeedClinics();
    this.clinicsMap.clear();
    for (const c of seeds) {
      this.clinicsMap.set(c.clinicId, c);
    }
    this.currentConfig = seeds[0];
    this.saveAllClinics();
    return this.currentConfig;
  }
}

export const clinicProfileService = ClinicProfileService.getInstance();
