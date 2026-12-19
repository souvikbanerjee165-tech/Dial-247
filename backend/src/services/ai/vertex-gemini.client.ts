import fs from 'fs';
import path from 'path';
import { GoogleGenAI, type GoogleGenAIOptions } from '@google/genai';
import { config } from '../../config/env.js';

export const PRIMARY_VOICE_FLASH_MODEL =
  process.env.VERTEX_VOICE_MODEL ||
  process.env.GEMINI_VOICE_MODEL ||
  'gemini-3.5-flash-lite';

export const FALLBACK_VOICE_FLASH_MODELS: readonly string[] = [
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite',
];

export const PRIMARY_TTS_MODEL = 'gemini-3.8-flash-tts';
export const FALLBACK_TTS_MODEL = 'gemini-3.8-flash-lite-tts';

export const VERTEX_LIVE_AUDIO_MODELS: readonly string[] = [
  'gemini-live-2.5-flash-native-audio',
];

export const GEMINI_LIVE_AUDIO_MODELS: readonly string[] = [
  'gemini-2.5-flash-native-audio-latest',
];

export const LIVE_AUDIO_MODELS: readonly string[] = [
  'gemini-live-2.5-flash-native-audio',
  'gemini-2.5-flash-native-audio-latest',
];

export interface ServiceAccountCredentials {
  type: 'service_account';
  project_id?: string;
  private_key_id?: string;
  private_key: string;
  client_email: string;
  client_id?: string;
  token_uri?: string;
  universe_domain?: string;
}

let cachedSaPath: string | null = null;
let cachedSaCredentials: ServiceAccountCredentials | null = null;

/**
 * Safely loads Google Cloud Service Account JSON credentials from VERTEX_SERVICE_ACCOUNT_PATH
 * (defaults to ./vertex-key.json, which is git-ignored).
 */
export function loadVertexServiceAccountCredentials(): ServiceAccountCredentials | null {
  const configuredPath = (
    process.env.VERTEX_SERVICE_ACCOUNT_PATH ||
    config.gemini.vertexServiceAccountPath ||
    './vertex-key.json'
  ).trim();
  if (!configuredPath) return null;

  const resolvedPath = path.isAbsolute(configuredPath)
    ? configuredPath
    : path.resolve(process.cwd(), configuredPath);

  if (cachedSaPath === resolvedPath && cachedSaCredentials) {
    return cachedSaCredentials;
  }

  try {
    if (!fs.existsSync(resolvedPath)) {
      return null;
    }
    const raw = fs.readFileSync(resolvedPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ServiceAccountCredentials>;
    if (
      parsed &&
      parsed.type === 'service_account' &&
      typeof parsed.client_email === 'string' &&
      parsed.client_email.trim().length > 0 &&
      typeof parsed.private_key === 'string' &&
      parsed.private_key.includes('BEGIN PRIVATE KEY')
    ) {
      cachedSaPath = resolvedPath;
      cachedSaCredentials = parsed as ServiceAccountCredentials;
      return cachedSaCredentials;
    }
  } catch (err: any) {
    console.warn(`[VertexGemini] Failed to load service account at ${resolvedPath}: ${err?.message || err}`);
  }

  return null;
}

function getValidGeminiApiKey(): string {
  const key = (process.env.GEMINI_API_KEY || config.gemini.apiKey || '').trim();
  if (!key || key.startsWith('your_gemini') || key.startsWith('your_google_gemini')) {
    return '';
  }
  return key;
}

function getValidVertexApiKey(): string {
  const key = (process.env.VERTEX_API_KEY || config.gemini.vertexApiKey || '').trim();
  if (!key || key.startsWith('your_')) {
    return '';
  }
  return key;
}

function getVertexProjectId(): string {
  const envProject = (
    process.env.VERTEX_PROJECT_ID ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    config.gemini.vertexProjectId ||
    ''
  ).trim();
  if (envProject) return envProject;
  return (loadVertexServiceAccountCredentials()?.project_id || '').trim();
}

function getVertexLocation(): string {
  return (
    process.env.VERTEX_LOCATION ||
    process.env.GOOGLE_CLOUD_LOCATION ||
    config.gemini.vertexLocation ||
    'global'
  ).trim();
}

function getVertexLiveLocation(): string {
  return (
    process.env.VERTEX_LIVE_LOCATION ||
    config.gemini.vertexLiveLocation ||
    'us-central1'
  ).trim();
}

function isVertexAiPreferred(): boolean {
  return (
    process.env.GOOGLE_GENAI_USE_VERTEXAI === 'true' ||
    process.env.VERTEX_AI_ENABLED === 'true' ||
    config.gemini.useVertexAi === true
  );
}

function buildVertexClients(location: string): GoogleGenAI[] {
  const clients: GoogleGenAI[] = [];
  const project = getVertexProjectId();
  const vertexApiKey = getValidVertexApiKey();
  const sa = loadVertexServiceAccountCredentials();

  // 1. Vertex Express API Key client (supports standard + express Vertex endpoints)
  if (vertexApiKey) {
    const opts: GoogleGenAIOptions = project
      ? { vertexai: true, project, location, apiKey: vertexApiKey }
      : { vertexai: true, location, apiKey: vertexApiKey };
    clients.push(new GoogleGenAI(opts));
  }

  // 2. Vertex Service Account JSON client (OAuth2 JWT auth for aiplatform.googleapis.com)
  if (sa) {
    const saProject = project || (sa.project_id || '').trim();
    if (saProject) {
      clients.push(
        new GoogleGenAI({
          vertexai: true,
          project: saProject,
          location,
          googleAuthOptions: {
            credentials: sa,
          },
        })
      );
    }
  }

  // 3. Vertex ADC fallback when explicitly requested without key/SA file
  if (clients.length === 0 && project && isVertexAiPreferred()) {
    clients.push(
      new GoogleGenAI({
        vertexai: true,
        project,
        location,
      })
    );
  }

  return clients;
}

function buildGeminiClient(): GoogleGenAI | null {
  const apiKey = getValidGeminiApiKey();
  if (!apiKey) return null;
  return new GoogleGenAI({ apiKey });
}

function assembleOrderedClients(vertexLocation: string): GoogleGenAI[] {
  const clients: GoogleGenAI[] = [];
  const geminiClient = buildGeminiClient();
  const vertexClients = buildVertexClients(vertexLocation);
  const preferVertex =
    isVertexAiPreferred() ||
    Boolean(loadVertexServiceAccountCredentials()) ||
    Boolean(getValidVertexApiKey());

  if (preferVertex) {
    clients.push(...vertexClients);
    if (geminiClient && process.env.HIPAA_STRICT_MODE !== 'true') {
      clients.push(geminiClient);
    }
  } else {
    if (geminiClient) clients.push(geminiClient);
    clients.push(...vertexClients);
  }

  return clients;
}

export interface LiveModelTarget {
  client: GoogleGenAI;
  model: string;
  provider: 'vertex' | 'gemini';
}

/**
 * Pairs configured GoogleGenAI clients with provider-appropriate Live Audio models.
 * Vertex AI clients + `gemini-live-2.5-flash-native-audio` are always tried first.
 */
export function createGoogleGenAILiveTargetsWithFailover(): LiveModelTarget[] {
  const targets: LiveModelTarget[] = [];
  const vertexClients = buildVertexClients(getVertexLiveLocation());
  for (const client of vertexClients) {
    for (const model of VERTEX_LIVE_AUDIO_MODELS) {
      targets.push({ client, model, provider: 'vertex' });
    }
  }

  if (process.env.HIPAA_STRICT_MODE !== 'true') {
    const geminiClient = buildGeminiClient();
    if (geminiClient) {
      for (const model of GEMINI_LIVE_AUDIO_MODELS) {
        targets.push({ client: geminiClient, model, provider: 'gemini' });
      }
    }
  }

  return targets;
}

/**
 * Returns true if either Google Cloud Vertex AI (Express key, Service Account JSON, or ADC)
 * or Gemini Developer API is configured.
 */
export function isVertexOrGeminiConfigured(): boolean {
  const hasVertexExpress = Boolean(getValidVertexApiKey());
  const hasVertexSa = Boolean(loadVertexServiceAccountCredentials());
  const hasVertexAdc = isVertexAiPreferred() && Boolean(getVertexProjectId());
  const hasApiKey = Boolean(getValidGeminiApiKey());
  return hasVertexExpress || hasVertexSa || hasVertexAdc || hasApiKey;
}

/**
 * Returns configured GoogleGenAI clients for standard generateContent / TTS calls
 * (Vertex AI defaults to location 'global' for publisher model compatibility).
 */
export function createGoogleGenAIClientsWithFailover(): GoogleGenAI[] {
  return assembleOrderedClients(getVertexLocation());
}

/**
 * Returns configured GoogleGenAI clients for bidirectional Live Audio WebSockets
 * (Vertex AI Live endpoints require a regional location such as 'us-central1').
 */
export function createGoogleGenAILiveClientsWithFailover(): GoogleGenAI[] {
  return assembleOrderedClients(getVertexLiveLocation());
}

/**
 * Builds the primary configured @google/genai client.
 */
export function createGoogleGenAIClient(): GoogleGenAI | null {
  return createGoogleGenAIClientsWithFailover()[0] || null;
}

/**
 * Deduplicates ordered model candidates while ignoring blank entries.
 */
export function resolveVoiceFlashCandidates(preferredModel?: string): string[] {
  const ordered = [
    preferredModel,
    PRIMARY_VOICE_FLASH_MODEL,
    config.gemini.model,
    ...FALLBACK_VOICE_FLASH_MODELS,
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of ordered) {
    const clean = (m || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.length > 0 ? out : [...FALLBACK_VOICE_FLASH_MODELS];
}
