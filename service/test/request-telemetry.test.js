/* eslint-env mocha */
const assert = require("node:assert/strict");
const { once } = require("node:events");
const http = require("node:http");
const { createApp } = require("../app");
const { createRequestTelemetry } = require("../request-telemetry");

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function abortCallback(server, url) {
  const requestStarted = once(server, "request");
  const request = http.request(`${url}/return`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Content-Length": 200,
    },
  });
  request.on("error", () => {});
  request.write("state=private-value-partial-form");
  const [, response] = await requestStarted;
  const responseClosed = once(response, "close");
  request.destroy();
  await responseClosed;
}

describe("Redirect request telemetry", () => {
  it("sends the dashboard's request fields without OAuth values", async () => {
    const envelopes = [];
    const previousStatsbeatSetting = process.env.APPLICATION_INSIGHTS_NO_STATSBEAT;
    process.env.APPLICATION_INSIGHTS_NO_STATSBEAT = "true";
    const namespace = "ms-identity-redirect-handler";
    try {
      const telemetry = createRequestTelemetry(namespace, {
        connectionString: "InstrumentationKey=11111111-1111-1111-1111-111111111111;IngestionEndpoint=https://ingest.example",
        httpClient: {
          async sendRequest(request) {
            assert.equal(request.method, "POST");
            assert.equal(request.url, "https://ingest.example/v2.1/track");
            const batch = JSON.parse(request.body);
            envelopes.push(...batch);
            return {
              request,
              status: 200,
              headers: new Headers({ "Content-Type": "application/json" }),
              bodyAsText: JSON.stringify({
                itemsReceived: batch.length,
                itemsAccepted: batch.length,
                errors: [],
              }),
            };
          },
        },
      });
      assert.ok(telemetry);

      const app = createApp(telemetry);
      app.set("env", "test");
      const server = http.createServer(app);
      const url = await listen(server);
      try {
        const loginQuery = new URLSearchParams({
          login_url: "https://identity.example/authorize/private-value-idp",
          redirect_uri: "https://app.example/private-value-callback",
          state: "private-value-query-state",
          nonce: "private-value-nonce",
        });
        const login = await fetch(`${url}/login?${loginQuery}`, {
          redirect: "manual",
          headers: { Cookie: "session=private-value-cookie" },
        });
        assert.equal(login.status, 302);
        assert.match(login.headers.get("location"), /private-value-idp/);
        await login.text();

        const callback = await fetch(`${url}/return`, {
          method: "POST",
          body: new URLSearchParams({
            state: JSON.stringify({ originalState: "private-value-form-state" }),
            code: "private-value-auth-code",
            id_token: "private-value-id-token",
          }),
        });
        assert.equal(callback.status, 200);
        assert.match(await callback.text(), /private-value-auth-code/);

        const error = await fetch(`${url}/return`, {
          method: "POST",
          body: new URLSearchParams({
            error: "access_denied",
            error_description: "private-value-error-description",
          }),
        });
        assert.equal(error.status, 500);
        await error.text();

        const oversized = await fetch(`${url}/return`, {
          method: "POST",
          body: new URLSearchParams({ code: "x".repeat(101 * 1024) }),
        });
        assert.equal(oversized.status, 413);
        await oversized.text();

        const rejectedMethod = await fetch(`${url}/login`, { method: "HEAD" });
        assert.equal(rejectedMethod.status, 405);
        await abortCallback(server, url);
      } finally {
        await close(server);
        await telemetry.shutdown();
      }
    } finally {
      if (previousStatsbeatSetting === undefined) {
        delete process.env.APPLICATION_INSIGHTS_NO_STATSBEAT;
      } else {
        process.env.APPLICATION_INSIGHTS_NO_STATSBEAT = previousStatsbeatSetting;
      }
    }

    const requests = envelopes.filter((item) => item.data.baseType === "RequestData");
    assert.deepEqual(requests.map(({ data: { baseData } }) => [
      baseData.name,
      baseData.responseCode,
      baseData.success,
    ]), [
      ["GET /login", "302", true],
      ["POST /return", "200", true],
      ["POST /return", "500", false],
      ["POST /return", "413", false],
      ["POST /return", "499", false],
    ]);
    for (const item of requests) {
      assert.equal(item.tags["ai.cloud.role"], "ms-identity-redirect-handler");
      assert.equal(item.data.baseData.properties["k8s.namespace.name"], namespace);
      assert.match(item.data.baseData.duration, /^\d{2}:\d{2}:\d{2}\.\d+$/);
      assert.ok(!item.data.baseData.url);
    }
    assert.doesNotMatch(JSON.stringify(envelopes), /private-value/);
  });
});
