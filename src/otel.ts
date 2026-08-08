// Optional OpenTelemetry SDK wiring. The @opentelemetry/* packages are
// declared as optional peer dependencies in package.json — this module
// lazy-requires them and no-ops when either the packages are missing or
// OTEL_EXPORTER_OTLP_ENDPOINT is unset. Zero cost when unused.

import { logger } from "./logger";

let started = false;

export function maybeInitOtel(): void {
  if (started) return;
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return;
  started = true;
  try {
    // Dynamic require: the packages may not be installed. This branch is only
    // taken when the operator has both installed them AND set the endpoint,
    // so a missing module here is genuinely fatal to the operator's intent.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { NodeSDK } = require("@opentelemetry/sdk-node");
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { OTLPTraceExporter } = require("@opentelemetry/exporter-trace-otlp-http");
    const sdk = new NodeSDK({ traceExporter: new OTLPTraceExporter() });
    sdk.start();
    logger.info({ endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT }, "OTel SDK started");
    process.on("SIGTERM", () => sdk.shutdown().catch(() => {}));
  } catch (err) {
    logger.warn(
      { err: (err as Error).message },
      "OTEL_EXPORTER_OTLP_ENDPOINT set but @opentelemetry/sdk-node not installed — skipping OTel init"
    );
  }
}
