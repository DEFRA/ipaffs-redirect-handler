const { AzureMonitorTraceExporter } = require("@azure/monitor-opentelemetry-exporter");
const { ROOT_CONTEXT, SpanKind, SpanStatusCode } = require("@opentelemetry/api");
const { resourceFromAttributes } = require("@opentelemetry/resources");
const { BatchSpanProcessor, TracerProvider } = require("@opentelemetry/sdk-trace");

const serviceName = "ms-identity-redirect-handler";

function createRequestTelemetry(namespace, exporterOptions) {
  if (!exporterOptions.connectionString) return;
  if (!namespace) {
    console.warn("POD_NAMESPACE is required for redirect request telemetry");
    return;
  }

  let provider;
  try {
    const exporter = new AzureMonitorTraceExporter({
      ...exporterOptions,
      disableOfflineStorage: true,
    });
    provider = new TracerProvider({
      resource: resourceFromAttributes({ "service.name": serviceName }),
      spanProcessors: [new BatchSpanProcessor({ exporter, exportTimeoutMillis: 2000 })],
    });
  } catch {
    console.error("Could not initialize redirect request telemetry");
    return;
  }

  const tracer = provider.getTracer(serviceName);

  function trackRequest(req, res, next) {
    // Express also invokes GET routes for HEAD requests.
    if (req.method === "HEAD") return next();

    // Use the registered route template and omit OAuth request and response values.
    const route = req.route.path;
    const span = tracer.startSpan(
      `${req.method} ${route}`,
      {
        kind: SpanKind.SERVER,
        attributes: {
          "http.request.method": req.method,
          "http.route": route,
          "k8s.namespace.name": namespace,
        },
      },
      ROOT_CONTEXT
    );

    res.once("close", () => {
      // The parser can set a 400 for a disconnected client that did not receive it.
      const aborted = !res.writableFinished || (req.destroyed && !req.complete);
      const status = aborted ? 499 : res.statusCode;
      span.setAttribute("http.response.status_code", status);
      if (aborted || status >= 500) {
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      span.end();
    });

    next();
  }

  return { trackRequest, shutdown: () => provider.shutdown() };
}

module.exports = { createRequestTelemetry };
