// Optional OpenTelemetry tracing. The @opentelemetry/* packages are not
// dependencies of this package: an operator who wants tracing installs
// @opentelemetry/sdk-node and @opentelemetry/exporter-trace-otlp-http next
// to it and sets OTEL_EXPORTER_OTLP_ENDPOINT. Without both, this is a no-op.

import { logger } from "./logger";
import { redactUrl } from "./redact";

let started = false;
/** The started SDK, retained so the server's common shutdown path can
 * flush buffered spans on SIGINT and SIGTERM alike before exit. */
let sdkHandle: { shutdown(): Promise<void> } | undefined;

/** Flush and shut down the SDK, if started. Awaited by boot/bootStdio's
 * stopper before the process exits; bounded by that stopper's
 * shutdown-timeout force-exit. Never throws. */
export async function shutdownOtel(): Promise<void> {
  if (sdkHandle === undefined) return;
  const sdk = sdkHandle;
  sdkHandle = undefined;
  await sdk.shutdown().catch(() => {});
}

export function maybeInitOtel(): void {
  if (started) return;
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return;
  started = true;
  try {
    // Dynamic require: the packages are optional and may not be installed.
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { NodeSDK } = require("@opentelemetry/sdk-node");
    const { OTLPTraceExporter } = require("@opentelemetry/exporter-trace-otlp-http");
    /* eslint-enable @typescript-eslint/no-require-imports */
    const sdk = new NodeSDK({ traceExporter: new OTLPTraceExporter() });
    sdk.start();
    sdkHandle = sdk;
    logger.info({ endpoint: redactUrl(process.env.OTEL_EXPORTER_OTLP_ENDPOINT) }, "OTel SDK started");
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND";
    logger.warn(
      { err: (err as Error).message },
      missing
        ? "OTEL_EXPORTER_OTLP_ENDPOINT is set but the optional @opentelemetry packages are not installed — tracing disabled"
        : "OpenTelemetry failed to start — tracing disabled"
    );
  }
}
