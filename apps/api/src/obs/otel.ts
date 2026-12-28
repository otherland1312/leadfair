// OpenTelemetry wiring (ADR-016), disabled by default. Enable with OTEL_ENABLED=true and load
// before the app:  node --import ./apps/api/src/obs/otel.ts apps/api/src/server.ts
// Exports traces via OTLP/HTTP (OTEL_EXPORTER_OTLP_ENDPOINT) or to the console with
// OTEL_TRACES_EXPORTER=console. Instrumented: http (incoming + outgoing) and pg (inside a parent
// span only, so the job poller does not flood traces).
if (process.env.OTEL_ENABLED === "true") {
  // ESM: patch modules on import (import-in-the-middle) so node:http and pg get instrumented.
  const { register } = await import("node:module");
  register("@opentelemetry/instrumentation/hook.mjs", import.meta.url);
  const { NodeSDK } = await import("@opentelemetry/sdk-node");
  const { HttpInstrumentation } = await import("@opentelemetry/instrumentation-http");
  const { PgInstrumentation } = await import("@opentelemetry/instrumentation-pg");
  const { ConsoleSpanExporter } = await import("@opentelemetry/sdk-trace-base");
  const { OTLPTraceExporter } = await import("@opentelemetry/exporter-trace-otlp-http");
  const traceExporter =
    process.env.OTEL_TRACES_EXPORTER === "console" ? new ConsoleSpanExporter() : new OTLPTraceExporter();
  const sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME ?? "leadfair-api",
    traceExporter,
    // Statement text off: SQL parameters could carry PII.
    instrumentations: [
      new HttpInstrumentation(),
      new PgInstrumentation({ enhancedDatabaseReporting: false, requireParentSpan: true }),
    ],
  });
  sdk.start();
  process.once("SIGTERM", () => void sdk.shutdown());
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), level: "info", msg: "otel started" }) + "\n");
}
export {};
