import { Injectable } from '@nestjs/common';

/** One startup choice for capture, projection, effects and consumers; partial writer activation is unsupported. */
@Injectable()
export class StopRuntimeMode {
  readonly enabled: boolean;
  constructor() {
    const value = process.env.STOP_RUNTIME_MODE ?? 'legacy';
    if (!['legacy', 'durable-v1'].includes(value)) throw new Error('STOP_RUNTIME_MODE must be legacy or durable-v1');
    this.enabled = value === 'durable-v1';
  }
}
