export interface RuntimeConfig {
  host: string;
  port: number;
  merchantDatabaseUrl: string | undefined;
  redisUrl: string | undefined;
}

export function readRuntimeConfig(
  env: NodeJS.ProcessEnv,
  defaultPort: number,
): RuntimeConfig {
  const rawPort = env.PORT ?? String(defaultPort);
  if (!/^\d+$/.test(rawPort) || Number(rawPort) > 65535) {
    throw new Error('PORT must be an integer between 0 and 65535');
  }
  return {
    host: env.HOST || '127.0.0.1',
    port: Number(rawPort),
    merchantDatabaseUrl: env.MERCHANT_DATABASE_URL || undefined,
    redisUrl: env.REDIS_URL || undefined,
  };
}

export {
  closePilotDiagnostics,
  getDroppedPilotDiagnosticsCount,
  purgePilotDiagnostics,
  recordPilotDiagnostic,
  startPilotDiagnostics,
} from './pilot-diagnostics.js';
export type { PilotDiagnostic } from './pilot-diagnostics.js';
