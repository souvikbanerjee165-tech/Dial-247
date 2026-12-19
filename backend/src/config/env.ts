import dotenv from 'dotenv';
dotenv.config();

export const config = {
  port: parseInt(process.env.PORT || '4000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  cors: {
    allowedOrigins: (process.env.ALLOWED_ORIGINS || 'http://localhost:3000,http://localhost:5173,https://your-domain.vercel.app').split(','),
  },
  supabase: {
    url: process.env.SUPABASE_URL || '',
    serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
  },
  deepseek: {
    apiKey: process.env.DEEPSEEK_API_KEY || '',
    model: process.env.DEEPSEEK_MODEL || 'deepseek-flash',
    baseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1',
  },
  openai: {
    apiKey: process.env.OPENAI_API_KEY || '',
    model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    whisperModel: process.env.WHISPER_MODEL || 'whisper-1',
  },
  gemini: {
    apiKey: process.env.GEMINI_API_KEY || '',
    model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    vertexApiKey: process.env.VERTEX_API_KEY || '',
    vertexProjectId: process.env.VERTEX_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || '',
    vertexLocation: process.env.VERTEX_LOCATION || process.env.GOOGLE_CLOUD_LOCATION || 'global',
    vertexLiveLocation: process.env.VERTEX_LIVE_LOCATION || 'us-central1',
    vertexServiceAccountPath: process.env.VERTEX_SERVICE_ACCOUNT_PATH || './vertex-key.json',
    useVertexAi: process.env.GOOGLE_GENAI_USE_VERTEXAI === 'true' || process.env.VERTEX_AI_ENABLED === 'true',
  },
  channels: {
    whatsappEnabled: process.env.WHATSAPP_ENABLED === 'true',
    smsEnabled: process.env.SMS_ENABLED !== 'false',
    voiceEnabled: process.env.VOICE_ENABLED !== 'false',
    webChatEnabled: process.env.WEBCHAT_ENABLED !== 'false',
  },
  whatsapp: {
    apiToken: process.env.WHATSAPP_API_TOKEN || '',
    verifyToken: process.env.WHATSAPP_VERIFY_TOKEN || 'whatsapp_sales_assistant_verify_token',
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || '',
    appSecret: process.env.WHATSAPP_APP_SECRET || '',
  },
  ownerNotification: {
    email: process.env.OWNER_NOTIFICATION_EMAIL || '',
    phone: process.env.OWNER_NOTIFICATION_PHONE || '',
  },
  telnyx: {
    apiKey: process.env.TELNYX_API_KEY || '',
    publicKey: process.env.TELNYX_PUBLIC_KEY || '',
    hasPreviousPublicKeys: Boolean(process.env.TELNYX_PREVIOUS_PUBLIC_KEYS),
    webhookToleranceSeconds: parseInt(process.env.TELNYX_WEBHOOK_TOLERANCE_SECONDS || '300', 10),
    replayWindowSeconds: parseInt(process.env.TELNYX_REPLAY_WINDOW_SECONDS || '900', 10),
    sipConnectionId: process.env.TELNYX_SIP_CONNECTION_ID || '',
    phoneNumber: process.env.TELNYX_PHONE_NUMBER || '+15552345678',
    applicationId: process.env.TELNYX_APPLICATION_ID || '',
    twilioAuthToken: process.env.TWILIO_AUTH_TOKEN || '',
  },
  sipCrypto: {
    keyConfigured: Boolean(process.env.SIP_ENCRYPTION_KEY),
    activeKeyId: process.env.SIP_ENCRYPTION_KEY_ID || 'k1',
    hasPreviousKeys: Boolean(process.env.SIP_ENCRYPTION_PREVIOUS_KEYS),
  },
  phiCrypto: {
    keyConfigured: Boolean(process.env.PHI_ENCRYPTION_KEY),
    activeKeyId: process.env.PHI_ENCRYPTION_KEY_ID || 'k1',
    hasPreviousKeys: Boolean(process.env.PHI_ENCRYPTION_PREVIOUS_KEYS),
  },
  hipaa: {
    strictMode: process.env.HIPAA_STRICT_MODE === 'true',
    openaiBaaEnabled: process.env.OPENAI_BAA_ENABLED === 'true' || process.env.HIPAA_OPENAI_BAA_SIGNED === 'true',
    audioRetentionTtlSeconds:
      process.env.AUDIO_RETENTION_TTL_SECONDS !== undefined && process.env.AUDIO_RETENTION_TTL_SECONDS.trim() !== ''
        ? Math.max(0, Number.isFinite(Number(process.env.AUDIO_RETENTION_TTL_SECONDS)) ? parseInt(process.env.AUDIO_RETENTION_TTL_SECONDS, 10) : 0)
        : 86400,
  },
  pms: {
    openDentalBaseUrl: process.env.OPEN_DENTAL_BASE_URL || 'https://api.opendental.com/api/v1',
    openDentalDevKey: process.env.OPEN_DENTAL_DEV_KEY || '',
    openDentalCustKey: process.env.OPEN_DENTAL_CUST_KEY || '',
    simulationMode: process.env.PMS_SIMULATION_MODE === 'true',
    nexhealthApiKey: process.env.NEXHEALTH_API_KEY || '',
    nexhealthBaseUrl: process.env.NEXHEALTH_BASE_URL || 'https://nexhealth.info',
    nexhealthApiVersion: process.env.NEXHEALTH_API_VERSION || 'v3.0.0',
    nexhealthSubdomain: process.env.NEXHEALTH_SUBDOMAIN || '',
    nexhealthLocationId: process.env.NEXHEALTH_LOCATION_ID || '',
  },
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY || '',
    publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || '',
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
    apiBaseUrl: process.env.STRIPE_API_BASE_URL || 'https://api.stripe.com',
    simulationMode: process.env.PAYMENTS_SIMULATION_MODE === 'true',
  },
  stedi: {
    apiKey: process.env.STEDI_API_KEY || '',
    baseUrl: process.env.STEDI_BASE_URL || 'https://healthcare.us.stedi.com',
    simulationMode: process.env.INSURANCE_SIMULATION_MODE === 'true',
  },
};
