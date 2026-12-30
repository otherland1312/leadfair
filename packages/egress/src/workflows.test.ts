// @relation(US-261-AC2, scope=file)
// The Workflows URL allow-list and shape check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkWorkflowsUrl, urlTail, WorkflowsUrlRefused } from "./workflows.ts";

const reason = (url: string, policy = {}) => {
  try {
    checkWorkflowsUrl(url, policy);
    return "ok";
  } catch (e) {
    assert.ok(e instanceof WorkflowsUrlRefused);
    return e.reason;
  }
};

// @relation(US-261-AC2, scope=range_start)
test("only Workflows trigger URLs on https 443 of the allow-listed hosts are accepted", () => {
  const path =
    "/workflows/0a1b2c/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=abc";
  assert.equal(reason(`https://prod-12.westeurope.logic.azure.com:443${path}`), "ok");
  assert.equal(reason(`https://prod-12.westeurope.logic.azure.com${path}`), "ok");
  assert.equal(
    reason(`https://default1a2b.environment.api.powerplatform.com:443/powerautomate/automations/direct${path}`),
    "ok",
  );
  assert.equal(reason(`http://prod-12.westeurope.logic.azure.com${path}`), "not_https");
  assert.equal(reason(`https://prod-12.westeurope.logic.azure.com:8443${path}`), "port_not_allowed");
  assert.equal(reason(`https://logic.azure.com.evil.example${path}`), "host_not_allowed");
  assert.equal(reason(`https://evil.example/x.logic.azure.com${path}`), "host_not_allowed");
  assert.equal(reason(`https://user:pw@prod-12.westeurope.logic.azure.com${path}`), "not_a_url");
  assert.equal(
    reason("https://prod-12.westeurope.logic.azure.com/workflows/abc/triggers/manual/paths/invoke"),
    "not_a_workflow",
    "no sig",
  );
  assert.equal(reason("https://prod-12.westeurope.logic.azure.com/other?sig=x"), "not_a_workflow");
  assert.equal(reason("https://kessler.webhook.office.com/webhookb2/abc@def/IncomingWebhook/x/y"), "office_connector");
  assert.equal(reason("not a url"), "not_a_url");
  assert.equal(reason(`https://x.logic.azure.com/${"a".repeat(2100)}`), "too_long");
  assert.equal(reason(`http://169.254.169.254${path}`), "not_https");
  assert.equal(reason(`https://169.254.169.254${path}`), "host_not_allowed", "metadata address: not on the allow-list");
  // dev / test: the mock server on loopback over http, any port, only with the overrides
  assert.equal(
    reason(`http://127.0.0.1:5123${path}`, { allowHttp: true, allowPrivate: true, extraHosts: ["127.0.0.1"] }),
    "ok",
  );
  assert.equal(reason(`http://127.0.0.1:5123${path}`, { allowHttp: true, extraHosts: ["127.0.0.1"] }), "not_public");
  assert.equal(urlTail(`https://x.logic.azure.com${path}`), "ig=abc");
});
// @relation(US-261-AC2, scope=range_end)

// @relation(US-261-AC2, scope=range_start)
test("strict host labels and an anchored trigger path", () => {
  const path = "/workflows/0a1b2c/triggers/manual/paths/invoke?sig=abc";
  assert.equal(reason(`https://.logic.azure.com${path}`), "host_not_allowed");
  assert.equal(reason(`https://a..logic.azure.com${path}`), "host_not_allowed");
  assert.equal(reason(`https://a_b.logic.azure.com${path}`), "host_not_allowed");
  assert.equal(
    reason(`https://prod-12.westeurope.logic.azure.com/x${path}`),
    "not_a_workflow",
    "path must start with /workflows/",
  );
  assert.equal(reason(`https://org1.environment.api.powerplatform.com/powerautomate/automations/direct${path}`), "ok");
  assert.equal(reason(`https://org1.environment.api.powerplatform.com/other/direct${path}`), "not_a_workflow");
});
// @relation(US-261-AC2, scope=range_end)
