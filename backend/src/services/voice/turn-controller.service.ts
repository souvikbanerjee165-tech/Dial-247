/**
 * Real-Time Voice Activity & Conversational Turn Controller
 * Adapted from Pipecat (BSD-2-Clause License: https://github.com/pipecat-ai/pipecat)
 * 
 * Manages human-agent vocal interruptions, barge-in thresholds,
 * exponential volume smoothing, and natural conversational cadence
 * for browser and telephony calls.
 */

export enum VocalTurnState {
  QUIET = 'QUIET',
  STARTING = 'STARTING',
  SPEAKING = 'SPEAKING',
  STOPPING = 'STOPPING',
}

export interface TurnControllerConfig {
  confidenceThreshold: number; // 0.0 - 1.0
  startSilenceSecs: number;    // time to confirm speech start
  stopSilenceSecs: number;     // time to confirm speech end
  minVolumeThreshold: number;  // min dB level to avoid background ambient noise
  interruptionBargeIn: boolean; // allow human to talk over AI
}

export class ConversationalTurnController {
  private state: VocalTurnState = VocalTurnState.QUIET;
  private smoothedVolume: number = 0;
  private speechStartTimestamp: number | null = null;
  private speechStopTimestamp: number | null = null;

  private config: TurnControllerConfig = {
    confidenceThreshold: 0.65,
    startSilenceSecs: 0.18, // 180ms for snappy natural response
    stopSilenceSecs: 0.45,  // 450ms pause before AI concludes human finished sentence
    minVolumeThreshold: 0.05,
    interruptionBargeIn: true,
  };

  constructor(customConfig?: Partial<TurnControllerConfig>) {
    if (customConfig) {
      this.config = { ...this.config, ...customConfig };
    }
  }

  /**
   * Exponential moving average volume smoothing (from Pipecat AudioVolumeTracker)
   */
  private smoothVolume(currentVolume: number): number {
    const alpha = 0.65;
    this.smoothedVolume = alpha * currentVolume + (1 - alpha) * this.smoothedVolume;
    return this.smoothedVolume;
  }

  /**
   * Analyzes an incoming audio chunk (or volume meter frame)
   * Returns current turn state and whether AI speech output should be interrupted immediately.
   */
  processAudioFrame(rawVolume: number, nowMs: number = Date.now()): {
    state: VocalTurnState;
    shouldBargeInInterrupt: boolean;
    hasCompletedUtterance: boolean;
  } {
    const isLoudEnough = rawVolume >= this.config.minVolumeThreshold;
    this.smoothVolume(rawVolume);

    let shouldBargeInInterrupt = false;
    let hasCompletedUtterance = false;

    switch (this.state) {
      case VocalTurnState.QUIET:
        if (isLoudEnough) {
          this.state = VocalTurnState.STARTING;
          this.speechStartTimestamp = nowMs;
        }
        break;

      case VocalTurnState.STARTING:
        if (isLoudEnough) {
          const elapsedSecs = (nowMs - (this.speechStartTimestamp || nowMs)) / 1000;
          if (elapsedSecs >= this.config.startSilenceSecs) {
            this.state = VocalTurnState.SPEAKING;
            if (this.config.interruptionBargeIn) {
              shouldBargeInInterrupt = true;
            }
          }
        } else {
          // False trigger / brief background click
          this.state = VocalTurnState.QUIET;
          this.speechStartTimestamp = null;
        }
        break;

      case VocalTurnState.SPEAKING:
        if (!isLoudEnough) {
          this.state = VocalTurnState.STOPPING;
          this.speechStopTimestamp = nowMs;
        }
        break;

      case VocalTurnState.STOPPING:
        if (isLoudEnough) {
          // Human paused briefly and continued speaking
          this.state = VocalTurnState.SPEAKING;
          this.speechStopTimestamp = null;
        } else {
          const pauseSecs = (nowMs - (this.speechStopTimestamp || nowMs)) / 1000;
          if (pauseSecs >= this.config.stopSilenceSecs) {
            this.state = VocalTurnState.QUIET;
            this.speechStopTimestamp = null;
            this.speechStartTimestamp = null;
            hasCompletedUtterance = true;
          }
        }
        break;
    }

    return {
      state: this.state,
      shouldBargeInInterrupt,
      hasCompletedUtterance,
    };
  }

  getState(): VocalTurnState {
    return this.state;
  }

  reset(): void {
    this.state = VocalTurnState.QUIET;
    this.smoothedVolume = 0;
    this.speechStartTimestamp = null;
    this.speechStopTimestamp = null;
  }
}
