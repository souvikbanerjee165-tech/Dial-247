import { spawn, ChildProcess } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';

export interface CachedAudioClip {
  clipId: string;
  wavBuffer: Buffer;
  createdAt: number;
  voice: string;
  latencyMs: number;
}

/**
 * Built-In Kokoro-82M ONNX Neural Voice Manager
 * - Auto-spawns `kokoro_server/server.py` when the Node.js server boots so Kokoro is built-in.
 * - Keeps Kokoro-82M ONNX warm in RAM for ~150-220ms synthesis latency.
 * - Caches WAV audio clips in memory so Telnyx PSTN calls can play Kokoro audio via `<Play>`.
 */
export class KokoroManagerService {
  private static instance: KokoroManagerService;
  private kokoroProcess: ChildProcess | null = null;
  private isSpawning = false;
  private clipCache = new Map<string, CachedAudioClip>();
  private readonly serverUrl = process.env.KOKORO_SERVER_URL || 'http://127.0.0.1:8880';

  private constructor() {}

  public static getInstance(): KokoroManagerService {
    if (!KokoroManagerService.instance) {
      KokoroManagerService.instance = new KokoroManagerService();
    }
    return KokoroManagerService.instance;
  }

  /**
   * Checks if Kokoro local FastAPI server is healthy
   */
  public async isOnline(timeoutMs = 1500): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetch(`${this.serverUrl}/health`, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) return false;
      const data = (await res.json()) as any;
      return data?.status === 'online';
    } catch {
      return false;
    }
  }

  /**
   * Ensures the built-in Kokoro-82M ONNX server is running in the background
   */
  public async ensureStarted(): Promise<boolean> {
    if (await this.isOnline(1200)) {
      return true;
    }
    if (this.isSpawning) {
      return false;
    }

    const scriptPath = path.resolve(process.cwd(), 'kokoro_server', 'server.py');
    const modelPath = path.resolve(process.cwd(), 'kokoro_server', 'models', 'kokoro-v1.0.onnx');

    if (!fs.existsSync(scriptPath) || !fs.existsSync(modelPath)) {
      console.warn('[KokoroManager] Kokoro server.py or model assets not found on disk.');
      return false;
    }

    this.isSpawning = true;
    console.log('🎙️ [KokoroManager] Auto-starting built-in Kokoro-82M ONNX Neural TTS server on :8880...');

    try {
      const venvPython = path.resolve(process.cwd(), 'venv', 'bin', 'python3');
      const pythonCmd = fs.existsSync(venvPython)
        ? venvPython
        : process.platform === 'win32'
        ? 'py'
        : 'python3';
      this.kokoroProcess = spawn(pythonCmd, [scriptPath], {
        cwd: path.resolve(process.cwd(), 'kokoro_server'),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false,
      });

      this.kokoroProcess.stdout?.on('data', (chunk) => {
        const line = String(chunk).trim();
        if (line.includes('Model loaded') || line.includes('Uvicorn running')) {
          console.log(`🎙️ ${line}`);
        }
      });

      this.kokoroProcess.on('exit', () => {
        this.kokoroProcess = null;
        this.isSpawning = false;
      });

      // Poll up to 10 seconds for ONNX model warmup in RAM
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 500));
        if (await this.isOnline(800)) {
          this.isSpawning = false;
          console.log('✅ [KokoroManager] Built-in Kokoro-82M ONNX Voice Engine is ONLINE and warm in RAM!');
          return true;
        }
      }
    } catch (err: any) {
      console.warn('[KokoroManager] Could not spawn Python Kokoro process:', err.message);
    }

    this.isSpawning = false;
    return false;
  }

  /**
   * Synthesizes speech via Kokoro-82M and stores a short-lived WAV clip for Telnyx `<Play>` or Web playback
   */
  public async synthesizeClip(
    text: string,
    voice: string = 'af_sarah',
    speed: number = 1.05
  ): Promise<{
    clipId: string;
    audioBase64: string;
    wavBuffer: Buffer;
    latencyMs: number;
    voice: string;
  } | null> {
    const startT = performance.now();
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);

      const res = await fetch(`${this.serverUrl}/synthesize/base64`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          voice: voice || 'af_sarah',
          speed: speed || 1.05,
        }),
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (!res.ok) return null;
      const data = (await res.json()) as any;
      if (!data?.audio_base64) return null;

      const cleanB64 = String(data.audio_base64).replace(/^data:audio\/\w+;base64,/, '');
      const wavBuffer = Buffer.from(cleanB64, 'base64');
      const latencyMs = Math.round(performance.now() - startT);
      const clipId = `kclip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      this.clipCache.set(clipId, {
        clipId,
        wavBuffer,
        createdAt: Date.now(),
        voice: data.voice || voice,
        latencyMs,
      });

      // Prune clips older than 15 minutes
      const cutoff = Date.now() - 15 * 60 * 1000;
      for (const [key, val] of this.clipCache.entries()) {
        if (val.createdAt < cutoff) this.clipCache.delete(key);
      }

      return {
        clipId,
        audioBase64: data.audio_base64,
        wavBuffer,
        latencyMs,
        voice: data.voice || voice,
      };
    } catch {
      return null;
    }
  }

  public getClip(clipId: string): CachedAudioClip | undefined {
    return this.clipCache.get(clipId);
  }
}

export const kokoroManagerService = KokoroManagerService.getInstance();
