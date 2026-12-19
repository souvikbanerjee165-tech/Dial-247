import fs from 'node:fs';
import path from 'node:path';
import { supabase } from '../../config/supabase.js';
import { config } from '../../config/env.js';

const BUCKET = process.env.SUPABASE_RECORDINGS_BUCKET || 'dial247-recordings';

function isSupabaseReady(): boolean {
  return Boolean(
    config.supabase.url &&
      !config.supabase.url.includes('your-project-ref') &&
      config.supabase.serviceRoleKey &&
      !config.supabase.serviceRoleKey.includes('your_supabase')
  );
}

function sanitizeSegment(raw: string): string {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
}

function safeExt(raw?: string): 'mp3' | 'wav' | 'ogg' {
  const lower = String(raw || 'mp3').toLowerCase();
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('ogg')) return 'ogg';
  return 'mp3';
}

export interface StoredRecordingResult {
  backend: 'supabase_storage' | 'local_disk';
  storagePath: string;
  playbackUrl: string;
}

class RecordingStorageService {
  public buildObjectPath(tenantId: string, callId: string, ext: 'mp3' | 'wav' | 'ogg' = 'mp3'): string {
    return `${sanitizeSegment(tenantId) || 'default'}/${sanitizeSegment(callId)}.${ext}`;
  }

  public async storeAudioBuffer(
    tenantId: string,
    callId: string,
    buffer: Buffer,
    extInput = 'mp3'
  ): Promise<StoredRecordingResult> {
    const ext = safeExt(extInput);
    const objectPath = this.buildObjectPath(tenantId, callId, ext);
    const contentType = ext === 'mp3' ? 'audio/mpeg' : `audio/${ext}`;

    if (isSupabaseReady()) {
      try {
        const { error } = await supabase.storage.from(BUCKET).upload(objectPath, buffer, {
          contentType,
          upsert: true,
        });
        if (!error) {
          const signed = await this.getSignedUrl(objectPath, 3600);
          return {
            backend: 'supabase_storage',
            storagePath: objectPath,
            playbackUrl: signed || `/api/v1/cti/recordings/${encodeURIComponent(callId)}/audio`,
          };
        }
      } catch {
        // Fallback to local disk
      }
    }

    const recordingsDir = path.resolve(process.cwd(), 'data', 'cti_recordings');
    fs.mkdirSync(recordingsDir, { recursive: true });
    const fileName = `${sanitizeSegment(callId)}.${ext}`;
    fs.writeFileSync(path.join(recordingsDir, fileName), buffer);

    return {
      backend: 'local_disk',
      storagePath: fileName,
      playbackUrl: `/api/v1/cti/recordings/${encodeURIComponent(callId)}/audio`,
    };
  }

  public async getSignedUrl(objectPath: string, expiresInSec = 3600): Promise<string | null> {
    if (!isSupabaseReady()) return null;
    try {
      const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(objectPath, expiresInSec);
      if (error || !data?.signedUrl) return null;
      return data.signedUrl;
    } catch {
      return null;
    }
  }

  public findLocalRecording(callId: string): { filePath: string; contentType: string } | null {
    const safeId = sanitizeSegment(callId);
    if (!safeId) return null;
    const recordingsDir = path.resolve(process.cwd(), 'data', 'cti_recordings');
    for (const ext of ['mp3', 'wav', 'ogg'] as const) {
      const candidate = path.join(recordingsDir, `${safeId}.${ext}`);
      if (fs.existsSync(candidate)) {
        return {
          filePath: candidate,
          contentType: ext === 'mp3' ? 'audio/mpeg' : `audio/${ext}`,
        };
      }
    }
    return null;
  }
}

export const recordingStorageService = new RecordingStorageService();
