// Static API reference rendered from the OpenAPI document (no scripts, no external assets), served
// at /v1/docs and written to docs/api/index.html by tools/api/build-docs.ts.
type Json = Record<string, any>;

const esc = (s: unknown) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!,
  );
const code = (s: string) => `<code>${esc(s)}</code>`;

function schemaText(s: Json | undefined, depth = 0): string {
  if (!s) return "";
  if (s.$ref) {
    const name = String(s.$ref).split("/").pop()!;
    return `<a href="#schema-${esc(name)}">${esc(name)}</a>`;
  }
  if (depth > 6) return "...";
  if (s.anyOf || s.oneOf) return (s.anyOf ?? s.oneOf).map((x: Json) => schemaText(x, depth + 1)).join(" | ");
  const t = Array.isArray(s.type) ? s.type.join(" | ") : s.type;
  if (t === "array") return `array of ${schemaText(s.items, depth + 1)}`;
  if (s.enum) return s.enum.map((v: unknown) => code(JSON.stringify(v))).join(" | ");
  if (s.const !== undefined) return code(JSON.stringify(s.const));
  if (t === "object" && s.properties) {
    const req = new Set<string>(s.required ?? []);
    return `<ul class="props">${Object.entries(s.properties as Record<string, Json>)
      .map(
        ([k, v]) =>
          `<li>${code(k)}${req.has(k) ? "" : " <i>optional</i>"}: ${schemaText(v, depth + 1)}${v.description ? ` <span class="d">${esc(v.description)}</span>` : ""}</li>`,
      )
      .join("")}</ul>`;
  }
  if (t === "object" && s.additionalProperties) return `map of ${schemaText(s.additionalProperties, depth + 1)}`;
  const extra = [
    s.format,
    s.maxLength !== undefined ? `max ${s.maxLength}` : "",
    s.minimum !== undefined ? `min ${s.minimum}` : "",
    s.maximum !== undefined ? `max ${s.maximum}` : "",
    s.default !== undefined ? `default ${JSON.stringify(s.default)}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  return `${esc(t ?? "any")}${extra ? ` (${esc(extra)})` : ""}`;
}

const VERIFY_SNIPPET = `import { createHmac, timingSafeEqual } from "node:crypto";

// secret = "whsec_..." from POST /v1/webhooks; body = the raw request body (string)
export function verify(secret, headers, body, toleranceSec = 300) {
  const id = headers["webhook-id"], ts = headers["webhook-timestamp"], sigs = headers["webhook-signature"];
  if (!id || !ts || !sigs || Math.abs(Date.now() / 1000 - Number(ts)) > toleranceSec) return false;
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const expected = createHmac("sha256", key).update(\`\${id}.\${ts}.\${body}\`).digest();
  return sigs.split(" ").some((s) => {
    const [v, b64] = s.split(",");
    const got = Buffer.from(b64 ?? "", "base64");
    return v === "v1" && got.length === expected.length && timingSafeEqual(got, expected);
  });
}`;

export function renderDocs(spec: Json): string {
  const ops: { tag: string; method: string; path: string; op: Json }[] = [];
  for (const [path, item] of Object.entries(spec.paths as Record<string, Json>))
    for (const [method, op] of Object.entries(item)) ops.push({ tag: op.tags?.[0] ?? "other", method, path, op });
  const tags = (spec.tags as { name: string; description: string }[]).filter((t) => ops.some((o) => o.tag === t.name));
  const opHtml = (o: (typeof ops)[number]) => {
    const params = (o.op.parameters ?? []) as Json[];
    const body = o.op.requestBody?.content ? Object.entries(o.op.requestBody.content as Record<string, Json>)[0] : null;
    return `<section class="op" id="op-${esc(o.op.operationId)}">
<h3><span class="m m-${esc(o.method)}">${esc(o.method.toUpperCase())}</span> ${code(o.path)}</h3>
<p>${esc(o.op.summary)}${o.op["x-required-scope"] ? ` &middot; scope ${code(o.op["x-required-scope"])}` : " &middot; public"}</p>
${o.op.description ? `<p class="d">${esc(o.op.description)}</p>` : ""}
${params.length ? `<table><tr><th>parameter</th><th>in</th><th>schema</th></tr>${params.map((p) => `<tr><td>${code(p.name)}${p.required ? " *" : ""}</td><td>${esc(p.in)}</td><td>${schemaText(p.schema)}${p.description ? ` <span class="d">${esc(p.description)}</span>` : ""}</td></tr>`).join("")}</table>` : ""}
${body ? `<p><b>body</b> (${esc(body[0])}): ${schemaText(body[1].schema)}</p>` : ""}
<table><tr><th>status</th><th>meaning</th><th>body</th></tr>${Object.entries(o.op.responses as Record<string, Json>)
      .map(
        ([s, r]) =>
          `<tr><td>${esc(s)}</td><td>${esc(r.description)}</td><td>${
            r.content
              ? Object.entries(r.content as Record<string, Json>)
                  .map(([ct, m]) => `${esc(ct)}: ${schemaText(m.schema)}`)
                  .join("<br>")
              : ""
          }</td></tr>`,
      )
      .join("")}</table>
</section>`;
  };
  const schemas = Object.entries(spec.components.schemas as Record<string, Json>)
    .map(
      ([name, s]) => `<section class="schema" id="schema-${esc(name)}"><h3>${esc(name)}</h3>${schemaText(s)}</section>`,
    )
    .join("\n");
  const hooks = Object.entries(spec.webhooks as Record<string, Json>)
    .map(([name, h]) => `<li>${code(name)}: ${schemaText(h.post.requestBody.content["application/json"].schema)}</li>`)
    .join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>LeadFair API ${esc(spec.info.version)}</title>
<style>
:root{--bg:#fff;--fg:#1b1f24;--mut:#59636e;--line:#d8dee4;--code:#f3f5f7;--acc:#0b5cad}
@media (prefers-color-scheme:dark){:root{--bg:#0f1216;--fg:#e6e9ec;--mut:#9aa4ae;--line:#2a3138;--code:#1a1f25;--acc:#6cb0f5}}
body{background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;margin:0 auto;max-width:980px;padding:16px}
code,pre{background:var(--code);border-radius:4px;font:13px ui-monospace,monospace;padding:1px 4px}pre{padding:12px;overflow-x:auto}
a{color:var(--acc)}table{border-collapse:collapse;width:100%;margin:6px 0}td,th{border:1px solid var(--line);padding:4px 6px;text-align:left;vertical-align:top}
.op,.schema{border-top:1px solid var(--line);padding:8px 0}.d{color:var(--mut)}.m{font:600 12px ui-monospace,monospace;padding:2px 6px;border-radius:4px;border:1px solid var(--line)}
.props{margin:2px 0;padding-left:18px}nav a{margin-right:10px}
</style></head><body>
<h1>LeadFair API <small>${esc(spec.info.version)}</small></h1>
<p>${esc(spec.info.description)}</p>
<p>Machine-readable: <a href="/v1/openapi.json">/v1/openapi.json</a> (OpenAPI 3.1).</p>
<nav>${tags.map((t) => `<a href="#tag-${esc(t.name)}">${esc(t.name)}</a>`).join("")}<a href="#webhooks">webhooks (outbound)</a><a href="#schemas">schemas</a></nav>
<h2>Quickstart</h2>
<pre>curl -s https://&lt;host&gt;/v1/leads?limit=10 -H "Authorization: Bearer lfk_&lt;id&gt;_&lt;secret&gt;"</pre>
${tags
  .map(
    (t) =>
      `<h2 id="tag-${esc(t.name)}">${esc(t.name)}</h2><p class="d">${esc(t.description)}</p>${ops
        .filter((o) => o.tag === t.name)
        .map(opHtml)
        .join("\n")}`,
  )
  .join("\n")}
<h2 id="webhooks">Webhooks (outbound)</h2>
<p>Deliveries are <code>POST</code> with JSON and the Standard Webhooks headers <code>webhook-id</code> (event id: deduplicate on it, delivery is at least once), <code>webhook-timestamp</code> and <code>webhook-signature</code>. Retries: exponential backoff with jitter for up to 24 h, then the delivery is dead-lettered (<code>GET /v1/webhooks/{id}/deliveries?status=dead</code>) and can be sent again by hand.</p>
<ul>${hooks}</ul>
<p>Verify a delivery (Node.js):</p><pre>${esc(VERIFY_SNIPPET)}</pre>
<h2 id="schemas">Schemas</h2>
${schemas}
</body></html>
`;
}
