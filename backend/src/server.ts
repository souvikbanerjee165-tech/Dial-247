import { createApp } from './app.js';
import { config } from './config/env.js';
import { geminiLiveAudioGateway } from './services/voice/gemini-live-audio.service.js';
import { assertSingleInstanceWebhookRuntime } from './services/security/telnyx-webhook.service.js';
import { PhiCryptoService } from './services/security/phi-crypto.service.js';
import { SipCryptoService } from './services/security/sip-crypto.service.js';

try {
  assertSingleInstanceWebhookRuntime();
  SipCryptoService.validateConfiguration();
  PhiCryptoService.validateConfiguration();

  if (process.env.NODE_ENV === 'production' && process.env.PAYMENTS_SIMULATION_MODE !== 'true') {
    const stripeKey = (process.env.STRIPE_SECRET_KEY || '').trim();
    const stripeWebhookSecret = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();
    const isLiveStripeKey = stripeKey.startsWith('sk_live_') || stripeKey.startsWith('rk_live_');
    if (isLiveStripeKey && !stripeWebhookSecret) {
      throw new Error(
        'StripeWebhookSecretMissing: STRIPE_WEBHOOK_SECRET is required in production when using a live Stripe key (sk_live_/rk_live_).'
      );
    }
    if (stripeKey && !stripeWebhookSecret) {
      console.warn(
        '⚠️ [Startup Notice] STRIPE_WEBHOOK_SECRET is unset; POST /api/v1/billing/stripe/webhook will fail closed (503) until configured.'
      );
    }
  }
} catch (err: any) {
  console.error('❌ FATAL Startup Refused:', err?.message || err);
  process.exit(1);
}

const app = createApp();

const server = app.listen(config.port, '0.0.0.0', () => {
  console.log(`🚀 EnamelSoft Dental AI Operating System API is running on http://localhost:${config.port}`);
  console.log(`🧠 Primary AI Brain: Google Gemini Flash (${config.gemini.model})`);
  console.log(`🩺 Health check available at: http://localhost:${config.port}/health`);
  console.log(`🌍 Environment: ${config.nodeEnv} | WhatsApp Optional Mode: ${config.channels.whatsappEnabled ? 'ENABLED' : 'OPTIONAL (US SMS/Voice First)'}`);

  // Attach Gemini Live Native Audio WebSocket gateway
  geminiLiveAudioGateway.attachToServer(server);
  console.log(`🎙️ [Gemini Live Audio] Real-Time Bidi WebSocket attached at ws://localhost:${config.port}/api/v1/voice/live-ws`);
  console.log(`📞 [Telnyx Live Stream] Gemini Native Audio Media Stream ready at ws://localhost:${config.port}/api/v1/voice/telnyx/stream`);
});

// Graceful shutdown handling for production deployments (Google Cloud / Docker / PM2)
const shutdown = (signal: string) => {
  console.log(`\n🛑 Received ${signal}. Starting graceful shutdown...`);
  server.close(() => {
    console.log('✅ HTTP server closed. Process exiting cleanly.');
    process.exit(0);
  });

  setTimeout(() => {
    console.error('⚠️ Forcefully terminating server due to lingering connections.');
    process.exit(1);
  }, 10000);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
