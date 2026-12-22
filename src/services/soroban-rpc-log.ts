import logger from "../utils/logger";

/**
 * Structured logging for failed Soroban RPC calls (Issue #1158), so operators
 * can tell timeouts apart from auth and simulation failures.
 */

export type SorobanRpcErrorCode =
  | "TIMEOUT"
  | "AUTH"
  | "SIMULATION"
  | "RPC_ERROR";

export interface SorobanRpcFailure {
  method: string;
  network: string;
  contractId?: string;
  durationMs: number;
  error: unknown;
}

export function classifySorobanError(message: string): SorobanRpcErrorCode {
  if (/timeout|timed out|ETIMEDOUT/i.test(message)) return "TIMEOUT";
  if (/unauthori[sz]ed|\bauth\b|signature|forbidden/i.test(message)) return "AUTH";
  if (/simulat/i.test(message)) return "SIMULATION";
  return "RPC_ERROR";
}

/** Removes Stellar secret seeds, bearer tokens and URL credentials. */
export function redactSecrets(message: string): string {
  return message
    .replace(/\bS[A-Z2-7]{55}\b/g, "[REDACTED]")
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/(\w+:\/\/)[^/\s@]+@/g, "$1[REDACTED]@")
    .replace(/([?&](?:api[_-]?key|token|secret)=)[^&\s]+/gi, "$1[REDACTED]");
}

export function logSorobanRpcFailure(failure: SorobanRpcFailure): void {
  const message =
    failure.error instanceof Error ? failure.error.message : String(failure.error);

  logger.warn("Soroban RPC call failed", {
    method: failure.method,
    network: failure.network,
    contractId: failure.contractId,
    durationMs: failure.durationMs,
    errorCode: classifySorobanError(message),
    error: redactSecrets(message),
  });
}
