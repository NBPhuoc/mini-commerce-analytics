export type PilotDiagnostic =
  | {
      source: 'application';
      event:
        | 'payment.outcome_unknown'
        | 'payment.capture_late'
        | 'payment.webhook_signature_rejected';
      orderId?: string;
      attemptId?: string;
      traceId?: string;
    }
  | {
      source: 'worker';
      event:
        'worker.job.started' | 'worker.job.completed' | 'worker.job.failed';
      job?: 'expiry' | 'reconciliation' | 'notification' | 'webhook_delivery';
      attempt?: number;
      durationMs?: number;
      statusCode?: number;
    }
  | {
      source: 'provider';
      event:
        | 'provider.webhook.delivery_succeeded'
        | 'provider.webhook.delivery_failed';
      attempt?: number;
      durationMs?: number;
      statusCode?: number;
    };

const DISABLED =
  'Pilot diagnostics are disabled until crash-safe cross-process store publication and cleanup are supported';

/** Diagnostics provisioning is disabled rather than risking an unowned partial store. */
export function createPilotDiagnostics(_path: string): never {
  throw new Error(DISABLED);
}

/** Existing stores cannot be opened while diagnostics is disabled. */
export function openPilotDiagnostics(_path: string): never {
  throw new Error(DISABLED);
}

/** No diagnostics cleanup is performed while diagnostics is disabled. */
export function purgePilotDiagnostics(
  _path: string,
  _now: Date = new Date(),
): never {
  throw new Error(DISABLED);
}

/** Best-effort producers remain harmless while the diagnostics sink is disabled. */
export function recordPilotDiagnostic(_event: PilotDiagnostic): void {}
