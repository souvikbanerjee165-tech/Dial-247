import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { clinicProfileService, ClinicProfileConfig } from '../config/clinic-profile.service.js';
import { requireAuthorizedClinicId } from '../../middleware/tenant.middleware.js';
import {
  decryptRecordPaths,
  encryptRecordPaths,
  PhiStorePathConfig,
} from '../security/phi-store-crypto.helper.js';

const QUARANTINE_CLINIC_ID = '__quarantine_unassigned__';

const AUDIT_EVENT_PHI_CONFIG: PhiStorePathConfig<AuditEventRecord> = {
  storeName: 'compliance_audit_store',
  getScope: (ev) => `${ev.clinicId || QUARANTINE_CLINIC_ID}:${ev.id}`,
  paths: ['patientName', 'ipAddress', 'userAgent', 'details'],
};

export type ComplianceAction =
  | 'PHI_VIEW'
  | 'PHI_EXPORT'
  | 'INTAKE_SUBMITTED'
  | 'LEGAL_SIGNATURE'
  | 'TCPA_CONSENT_OPT_IN'
  | 'TCPA_CONSENT_REVOKED'
  | 'RTE_INSURANCE_QUERY'
  | 'EMERGENCY_TRIAGE_ALERT'
  | 'COPAY_PRE_AUTHORIZED'
  | 'PMS_SCHEDULE_IMPORTED'
  | 'APPOINTMENT_REQUEST'
  | 'APPOINTMENT_STATUS_CHANGE';

export interface AuditEventRecord {
  id: string;
  clinicId?: string;
  timestampIso: string;
  action: ComplianceAction;
  actorId: string;
  actorRole: 'patient' | 'doctor' | 'front_desk' | 'system';
  patientId?: string;
  patientName?: string;
  ipAddress: string;
  userAgent?: string;
  details: string;
  prevHash?: string;
  sha256Checksum: string;
}

const GENESIS_HASH = '0000000000000000000000000000000000000000000000000000000000000000';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const AUDIT_STORE_FILE = path.join(DATA_DIR, 'compliance_audit_store.json');

export class ComplianceAuditService {
  private static instance: ComplianceAuditService;
  private auditEvents: AuditEventRecord[] = [];

  private constructor() {
    this.ensureDataDir();
    this.loadData();
    this.decryptLoadedEventsAndMigrate();
  }

  public static getInstance(): ComplianceAuditService {
    if (!ComplianceAuditService.instance) {
      ComplianceAuditService.instance = new ComplianceAuditService();
    }
    return ComplianceAuditService.instance;
  }

  private ensureDataDir(): void {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  }

  private loadData(): void {
    try {
      if (fs.existsSync(AUDIT_STORE_FILE)) {
        const raw = fs.readFileSync(AUDIT_STORE_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        this.auditEvents = Array.isArray(parsed)
          ? parsed.map((e: AuditEventRecord) => ({
              ...e,
              clinicId: e.clinicId || QUARANTINE_CLINIC_ID,
            }))
          : [];
        return;
      }
    } catch (err) {
      console.warn('[ComplianceAuditService] Initializing new audit log store.');
    }

    // Seed realistic compliance events
    const now = new Date();
    const seedEvents: Array<Omit<AuditEventRecord, 'id' | 'sha256Checksum'>> = [
      {
        timestampIso: new Date(now.getTime() - 86400000 * 2).toISOString(),
        action: 'TCPA_CONSENT_OPT_IN',
        actorId: 'pat-seed-01',
        actorRole: 'patient',
        patientId: 'pat-seed-01',
        patientName: 'Sophia Martinez',
        ipAddress: '172.56.21.89',
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5)',
        details: 'Explicit 10DLC SMS/RCS consent granted via booking widget with HIPAA disclosure acknowledgment.',
      },
      {
        timestampIso: new Date(now.getTime() - 86400000).toISOString(),
        action: 'INTAKE_SUBMITTED',
        actorId: 'pat-seed-01',
        actorRole: 'patient',
        patientId: 'pat-seed-01',
        patientName: 'Sophia Martinez',
        ipAddress: '172.56.21.89',
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5)',
        details: 'Medical history, medications, allergies, and ESIGN Act signature submitted.',
      },
      {
        timestampIso: new Date(now.getTime() - 43200000).toISOString(),
        action: 'RTE_INSURANCE_QUERY',
        actorId: 'system_cron',
        actorRole: 'system',
        patientId: 'pat-seed-01',
        patientName: 'Sophia Martinez',
        ipAddress: '127.0.0.1',
        details: '270 EDI eligibility inquiry sent to Delta Dental via clearinghouse. 271 active coverage response verified.',
      },
      {
        timestampIso: new Date(now.getTime() - 3600000).toISOString(),
        action: 'COPAY_PRE_AUTHORIZED',
        actorId: 'pat-seed-01',
        actorRole: 'patient',
        patientId: 'pat-seed-01',
        patientName: 'Sophia Martinez',
        ipAddress: '172.56.21.89',
        details: 'Pre-authorized $150 copay hold on Visa ending in 4242 for 1-click frictionless departure.',
      },
    ];

    let prevHash = GENESIS_HASH;
    for (const e of seedEvents) {
      const hash = this.computeChainedHash({
        prevHash,
        timestampIso: e.timestampIso,
        action: e.action,
        actorId: e.actorId,
        patientId: e.patientId,
        ipAddress: e.ipAddress,
        details: e.details,
      });

      this.auditEvents.unshift({
        id: `aud-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
        clinicId: 'clinic-demo-sandbox',
        ...e,
        prevHash,
        sha256Checksum: hash,
      });
      prevHash = hash;
    }

    this.saveData();
  }

  private computeChainedHash(params: {
    prevHash: string;
    timestampIso: string;
    action: string;
    actorId: string;
    patientId?: string;
    ipAddress: string;
    details: string;
  }): string {
    return crypto
      .createHash('sha256')
      .update(
        `${params.prevHash}|${params.timestampIso}|${params.action}|${params.actorId}|${params.patientId || 'none'}|${params.ipAddress}|${params.details}`
      )
      .digest('hex');
  }

  private decryptLoadedEventsAndMigrate(): void {
    let needsMigration = false;
    this.auditEvents = this.auditEvents.map((ev) => {
      const { value, hadPlaintext } = decryptRecordPaths(ev, AUDIT_EVENT_PHI_CONFIG);
      if (hadPlaintext) needsMigration = true;
      return value;
    });
    if (needsMigration) {
      this.saveData();
    }
  }

  private saveData(): void {
    try {
      const encryptedEvents = this.auditEvents.map((ev) =>
        encryptRecordPaths(ev, AUDIT_EVENT_PHI_CONFIG)
      );
      const tmpFile = `${AUDIT_STORE_FILE}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(encryptedEvents, null, 2), 'utf8');
      fs.renameSync(tmpFile, AUDIT_STORE_FILE);
    } catch (err) {
      console.error('[ComplianceAuditService] Failed saving audit store:', err);
    }
  }

  public logEvent(params: {
    clinicId?: string;
    action: ComplianceAction;
    actorId: string;
    actorRole: 'patient' | 'doctor' | 'front_desk' | 'system';
    patientId?: string;
    patientName?: string;
    ipAddress?: string;
    userAgent?: string;
    details: string;
  }): AuditEventRecord {
    const scopedClinic = requireAuthorizedClinicId(params.clinicId);
    const timestamp = new Date().toISOString();
    const ip = params.ipAddress || '127.0.0.1';
    const latestClinicEvent = this.auditEvents.find(
      (e) => (e.clinicId || QUARANTINE_CLINIC_ID) === scopedClinic
    );
    const prevHash = latestClinicEvent?.sha256Checksum || GENESIS_HASH;

    const hash = this.computeChainedHash({
      prevHash,
      timestampIso: timestamp,
      action: params.action,
      actorId: params.actorId,
      patientId: params.patientId,
      ipAddress: ip,
      details: params.details,
    });

    const event: AuditEventRecord = {
      id: `aud-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      clinicId: scopedClinic,
      timestampIso: timestamp,
      action: params.action,
      actorId: params.actorId,
      actorRole: params.actorRole,
      patientId: params.patientId,
      patientName: params.patientName,
      ipAddress: ip,
      userAgent: params.userAgent,
      details: params.details,
      prevHash,
      sha256Checksum: hash,
    };

    this.auditEvents.unshift(event);
    this.saveData();
    return event;
  }

  public verifyChainIntegrity(clinicId?: string): {
    valid: boolean;
    totalRecords: number;
    latestHash: string;
    brokenAtId?: string;
  } {
    const scopedClinic = requireAuthorizedClinicId(clinicId);
    const clinicEvents = this.auditEvents.filter(
      (e) => (e.clinicId || QUARANTINE_CLINIC_ID) === scopedClinic
    );
    // Events are stored newest-first (unshift). Only verify chained records that have prevHash.
    const chained = [...clinicEvents].filter((e) => Boolean(e.prevHash)).reverse();
    let expectedPrev = chained[0]?.prevHash || GENESIS_HASH;

    for (const ev of chained) {
      if (ev.prevHash !== expectedPrev) {
        return {
          valid: false,
          totalRecords: clinicEvents.length,
          latestHash: clinicEvents[0]?.sha256Checksum || GENESIS_HASH,
          brokenAtId: ev.id,
        };
      }
      const recomputed = this.computeChainedHash({
        prevHash: ev.prevHash,
        timestampIso: ev.timestampIso,
        action: ev.action,
        actorId: ev.actorId,
        patientId: ev.patientId,
        ipAddress: ev.ipAddress,
        details: ev.details,
      });
      if (recomputed !== ev.sha256Checksum) {
        return {
          valid: false,
          totalRecords: clinicEvents.length,
          latestHash: clinicEvents[0]?.sha256Checksum || GENESIS_HASH,
          brokenAtId: ev.id,
        };
      }
      expectedPrev = ev.sha256Checksum;
    }

    return {
      valid: true,
      totalRecords: clinicEvents.length,
      latestHash: clinicEvents[0]?.sha256Checksum || GENESIS_HASH,
    };
  }

  public getEvents(limit = 100, clinicId?: string): AuditEventRecord[] {
    const scopedClinic = requireAuthorizedClinicId(clinicId);
    return this.auditEvents
      .filter((e) => (e.clinicId || QUARANTINE_CLINIC_ID) === scopedClinic)
      .slice(0, limit);
  }

  /**
   * Generates downloadable RFC 4180 compliant CSV of all compliance events for the authorized clinic
   */
  public exportAuditLogCsv(clinicId?: string): string {
    const scopedClinic = requireAuthorizedClinicId(clinicId);
    const clinicEvents = this.auditEvents.filter(
      (e) => (e.clinicId || QUARANTINE_CLINIC_ID) === scopedClinic
    );
    const headers = [
      'Timestamp (UTC)',
      'Audit Event ID',
      'Action Code',
      'Actor ID',
      'Actor Role',
      'Patient ID',
      'Patient Name',
      'Client IP Address',
      'Integrity SHA-256 Hash',
      'Compliance Details',
    ];

    const escapeCsv = (str?: string) => {
      if (!str) return '""';
      const clean = String(str).replace(/"/g, '""');
      return `"${clean}"`;
    };

    const rows = clinicEvents.map((e) => [
      escapeCsv(e.timestampIso),
      escapeCsv(e.id),
      escapeCsv(e.action),
      escapeCsv(e.actorId),
      escapeCsv(e.actorRole),
      escapeCsv(e.patientId || 'N/A'),
      escapeCsv(e.patientName || 'N/A'),
      escapeCsv(e.ipAddress),
      escapeCsv(e.sha256Checksum),
      escapeCsv(e.details),
    ]);

    return [headers.join(','), ...rows.map((r) => r.join(','))].join('\r\n');
  }

  /**
   * Generates dynamic BAA agreement terms customized for the clinic
   */
  public getBaaAgreement(clinicConfig?: ClinicProfileConfig, clinicId?: string) {
    const scopedClinic = requireAuthorizedClinicId(clinicId || clinicConfig?.clinicId);
    const config = clinicConfig || clinicProfileService.getConfig(scopedClinic);
    const effectiveDate = new Date().toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });

    return {
      title: 'HIPAA Business Associate Agreement (BAA)',
      effectiveDate,
      coveredEntity: {
        legalName: config.legalBusinessName || config.name,
        practiceName: config.name,
        address: `${config.contact.address}, ${config.contact.city}, ${config.contact.state} ${config.contact.zip}`,
        phone: config.contact.phone,
        email: config.contact.email,
      },
      businessAssociate: {
        legalName: 'Dental Engagement Automation Technologies Inc.',
        serviceName: 'Enterprise AI Receptionist & Dental Operations Suite',
        address: '100 Tech Plaza, Suite 400, New York, NY 10001',
        contactEmail: 'compliance@dentalai.agency',
        dpoContact: 'dpo@dentalai.agency',
      },
      safeguardCommitments: [
        'Administrative Safeguards: Role-based access control, periodic workforce training, formal sanction policy, and annual risk assessments (45 CFR § 164.308).',
        'Physical Safeguards: Tier-IV AWS/Google Cloud US data centers, SOC-2 Type II certified biometric access, encrypted backup snapshots (45 CFR § 164.310).',
        'Technical Safeguards: End-to-end TLS 1.3 transport encryption, AES-256 data-at-rest encryption, non-repudiation SHA-256 event hashing, automatic logoff (45 CFR § 164.312).',
        'Breach Notification: Mandatory written notification within 24 hours of any verified security incident or unauthorized PHI disclosure (45 CFR § 164.410).',
        'Subprocessors Bound by BAA: Telnyx LLC (Telephony/SMS), Supabase Inc. (Database Storage), Stripe Inc. (PCI-DSS Level 1 Billing).',
      ],
      legalCfrReferences: [
        '45 CFR § 164.502(e) - Disclosures to Business Associates',
        '45 CFR § 164.504(e) - Standard Business Associate Contract Provisions',
        'TCPA 47 U.S.C. § 227 - Automated Telephone & Messaging Regulations',
        'ESIGN Act 15 U.S.C. § 7001 - Electronic Signatures in Global and National Commerce',
      ],
    };
  }
}

export const complianceAuditService = ComplianceAuditService.getInstance();
