import express, { Router, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { ClinicProvisioningService } from '../services/onboarding/provisioning.service.js';
import { requireAdminAuth } from '../middleware/auth.middleware.js';
import { publicDemoBookingRateLimiter } from '../middleware/security.middleware.js';

const router = Router();
const DATA_DIR = path.resolve(process.cwd(), 'data');
const LEADS_FILE = path.join(DATA_DIR, 'saas-demo-leads.json');
const DEMO_BOOKING_COOLDOWN_MS = 30 * 60 * 1000; // 30-minute deduplication cooldown

function normalizePhoneDigits(phone: string): string {
  return phone.replace(/\D/g, '');
}

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

// POST /api/v1/onboarding/book-saas-demo (Public B2B demo scheduler with anti-abuse protection)
router.post(
  '/book-saas-demo',
  express.json({ limit: '16kb' }),
  publicDemoBookingRateLimiter,
  async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const {
        fullName,
        practiceName,
        email,
        phone,
        cityState,
        currentPms,
        operatories,
        preferredDate,
        preferredSlot,
        notes,
        website,
        companyUrl,
        hp,
      } = body;

      // Honeypot bot-abuse protection
      if (
        (typeof website === 'string' && website.trim().length > 0) ||
        (typeof companyUrl === 'string' && companyUrl.trim().length > 0) ||
        (typeof hp === 'string' && hp.trim().length > 0)
      ) {
        return res.status(400).json({
          success: false,
          error: 'BotDetected',
          message: 'Invalid submission.',
        });
      }

      if (
        typeof fullName !== 'string' ||
        typeof phone !== 'string' ||
        typeof practiceName !== 'string' ||
        !fullName.trim() ||
        !phone.trim() ||
        !practiceName.trim()
      ) {
        return res.status(400).json({
          success: false,
          message: 'Doctor name, practice name, and mobile phone are required to reserve a demo.',
        });
      }

      // Field length validation
      if (
        fullName.length > 120 ||
        practiceName.length > 150 ||
        phone.length > 32 ||
        (typeof email === 'string' && email.length > 160) ||
        (typeof cityState === 'string' && cityState.length > 100) ||
        (typeof currentPms === 'string' && currentPms.length > 80) ||
        (typeof preferredDate === 'string' && preferredDate.length > 60) ||
        (typeof preferredSlot === 'string' && preferredSlot.length > 60) ||
        (typeof notes === 'string' && notes.length > 1000)
      ) {
        return res.status(400).json({
          success: false,
          error: 'FieldLengthExceeded',
          message: 'One or more booking fields exceed maximum allowed length.',
        });
      }

      const normalizedPhone = normalizePhoneDigits(phone);
      if (normalizedPhone.length < 7) {
        return res.status(400).json({
          success: false,
          message: 'Please provide a valid phone number.',
        });
      }
      const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';

      ensureDataDir();
      let leads: any[] = [];
      if (fs.existsSync(LEADS_FILE)) {
        try {
          leads = JSON.parse(fs.readFileSync(LEADS_FILE, 'utf8'));
        } catch {}
      }

      // Email / phone deduplication within cooldown window
      const now = Date.now();
      const duplicate = leads.find((l) => {
        const ts = l?.submittedAtIso ? Date.parse(l.submittedAtIso) : 0;
        if (!Number.isFinite(ts) || now - ts > DEMO_BOOKING_COOLDOWN_MS) return false;
        const existingPhone = typeof l.phone === 'string' ? normalizePhoneDigits(l.phone) : '';
        const existingEmail = typeof l.email === 'string' ? l.email.trim().toLowerCase() : '';
        return (
          (normalizedPhone && existingPhone === normalizedPhone) ||
          (normalizedEmail && existingEmail === normalizedEmail)
        );
      });
      if (duplicate) {
        return res.status(429).json({
          success: false,
          error: 'DuplicateDemoBooking',
          message: 'A demo inquiry for this phone or email was already received recently. Please wait before submitting again.',
        });
      }

      const parsedOps = operatories ? Number(operatories) : 4;
      const safeOps = Number.isFinite(parsedOps) ? Math.min(200, Math.max(1, Math.round(parsedOps))) : 4;

      const newLead = {
        id: `lead_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        fullName: fullName.trim(),
        practiceName: practiceName.trim(),
        email: normalizedEmail,
        phone: phone.trim(),
        cityState: typeof cityState === 'string' ? cityState.trim() : '',
        currentPms: typeof currentPms === 'string' && currentPms.trim() ? currentPms.trim() : 'Open Dental',
        operatories: safeOps,
        preferredDate: typeof preferredDate === 'string' && preferredDate.trim() ? preferredDate.trim() : 'This Week',
        preferredSlot:
          typeof preferredSlot === 'string' && preferredSlot.trim()
            ? preferredSlot.trim()
            : 'Morning (10:00 AM EST)',
        notes: typeof notes === 'string' ? notes.trim() : '',
        source: 'enamelsoft_saas_landing',
        status: 'pending_confirmation',
        submittedAtIso: new Date().toISOString(),
      };

      leads.unshift(newLead);
      fs.writeFileSync(LEADS_FILE, JSON.stringify(leads, null, 2), 'utf8');

      console.log(`[SaaS Demo Lead Captured] Doctor: ${newLead.fullName} • Practice: ${newLead.practiceName} • Phone: ${newLead.phone}`);

      res.status(201).json({
        success: true,
        message: 'Demo inquiry booked successfully! Our team will send an instant SMS confirmation.',
        leadId: newLead.id,
      });
    } catch (error: any) {
      console.error('[SaaS Demo Booking Error]:', error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// GET /api/v1/onboarding/saas-demo-leads (SuperAdmin lookup)
router.get('/saas-demo-leads', requireAdminAuth, async (_req: Request, res: Response) => {
  try {
    ensureDataDir();
    let leads: any[] = [];
    if (fs.existsSync(LEADS_FILE)) {
      try {
        leads = JSON.parse(fs.readFileSync(LEADS_FILE, 'utf8'));
      } catch {}
    }
    res.json({ success: true, count: leads.length, leads });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/v1/onboarding/provision (Requires SuperAdmin Auth)
router.post('/provision', requireAdminAuth, async (req: Request, res: Response) => {
  try {
    const {
      clinicName,
      doctorName,
      city,
      phone,
      email,
      openingHours,
      services,
      emergencyRules,
      notificationPhone,
    } = req.body;

    if (!clinicName || !phone) {
      return res.status(400).json({ success: false, message: 'clinicName and phone are required.' });
    }

    const result = await ClinicProvisioningService.provisionClinic({
      clinicName,
      doctorName: doctorName || 'Dr. Sarah Jensen, BDS',
      city: city || 'London',
      phone,
      email: email || 'contact@clinic.co.uk',
      openingHours: openingHours || 'Mon-Fri 8:30am - 6:00pm',
      services: services || [
        { name: 'Routine Exam & 3D Scan', price: 95, category: 'General' },
        { name: 'Emergency Pain Relief', price: 95, category: 'Emergency' },
        { name: 'Laser Teeth Whitening', price: 395, category: 'Cosmetic' },
        { name: 'Dental Implants', price: 2800, category: 'Implants' },
      ],
      emergencyRules,
      notificationPhone,
    });

    res.json(result);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
