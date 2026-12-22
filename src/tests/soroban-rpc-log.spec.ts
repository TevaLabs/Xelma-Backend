import logger from "../utils/logger";
import { withTimeout } from "../utils/timeout-wrapper";
import {
  classifySorobanError,
  logSorobanRpcFailure,
  redactSecrets,
} from "../services/soroban-rpc-log";

describe("Soroban RPC failure logging (#1158)", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("logs method, network, duration and error code for a forced timeout", async () => {
    const result = await withTimeout(() => new Promise<never>(() => {}), {
      timeoutMs: 10,
      operationName: "sorobanGetBalance",
      retries: 1,
    });
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => logger);

    logSorobanRpcFailure({
      method: "sorobanGetBalance",
      network: "testnet",
      durationMs: result.durationMs,
      error: result.error,
    });

    expect(warn).toHaveBeenCalledWith(
      "Soroban RPC call failed",
      expect.objectContaining({
        method: "sorobanGetBalance",
        network: "testnet",
        durationMs: result.durationMs,
        errorCode: "TIMEOUT",
      }),
    );
  });

  it("tells auth and simulation failures apart", () => {
    expect(classifySorobanError("Unauthorized request")).toBe("AUTH");
    expect(classifySorobanError("transaction simulation failed")).toBe("SIMULATION");
    expect(classifySorobanError("connection reset")).toBe("RPC_ERROR");
  });

  it("redacts secret seeds, tokens and URL credentials", () => {
    const seed = `S${"A".repeat(55)}`;
    const text = redactSecrets(
      `${seed} Bearer abc.def https://user:pass@rpc.example.org/?apikey=123`,
    );

    expect(text).not.toContain(seed);
    expect(text).not.toContain("abc.def");
    expect(text).not.toContain("user:pass");
    expect(text).not.toContain("123");
  });
});
