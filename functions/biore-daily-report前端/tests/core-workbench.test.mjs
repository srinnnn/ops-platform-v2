import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createClient, submissionIntent} from "../public/client.mjs";

const entry = "https://portal.example/p1/brand/biore/client.mjs";
const base = "/p1/brand/biore/api/";
function harness(responses) {
  const calls = [];
  const api = createClient(entry, async (url, options) => {
    calls.push({url, ...options});
    const response = responses.shift();
    assert.ok(response, "unexpected request: " + url.pathname);
    return response;
  }, () => "other=x; __Host-ops-core-csrf=token");
  return {api, calls};
}

test("Core entry contains only the file workflow and locally scoped assets", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  for (const match of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    assert.ok(match[1].startsWith("./"));
    await readFile(new URL("../public/" + match[1], import.meta.url));
  }
  assert.match(html, /name="template"/);
  assert.match(html, /name="page_input"/);
  assert.match(html, /name="inputs"[^>]+multiple/);
  assert.doesNotMatch(html, /\/extensions|\/shared\/|插件/);
});

test("a retried file submission keeps the same key across page instances", async () => {
  const memory = new Map();
  const storage = {getItem: k => memory.get(k), setItem: (k,v) => memory.set(k,v), removeItem: k => memory.delete(k)};
  const first = submissionIntent(storage, "/a", () => "first");
  const retry = submissionIntent(storage, "/a", () => "second");
  const {api, calls} = harness([Response.json({}, {status:503}), Response.json({job_id:"a"})]);
  const form = new FormData();
  await assert.rejects(api.submit(form, first.get()));
  assert.deepEqual(await api.submit(form, retry.get()), {job_id:"a"});
  for (const call of calls) {
    assert.equal(call.url.pathname, base + "runs");
    assert.equal(call.headers.get("Idempotency-Key"), "first");
    assert.equal(call.headers.get("X-CSRF-Token"), "token");
    assert.equal(call.body, form);
  }
  retry.clear();
  assert.equal(retry.get(), "second");
});

test("published files can be downloaded without republishing", async () => {
  const {api,calls} = harness([Response.json({authorization_id:"grant"}), new Response("bytes")]);
  assert.equal(await (await api.download("abc","report")).text(), "bytes");
  assert.equal(calls[0].url.pathname, base + "runs/abc/files/report/access-authorizations");
  assert.equal(calls[1].url.toString(), new URL(base + "runs/abc/files/report?authorization_id=grant",entry).href);
});

test("unpublished files are published then authorized before downloading", async () => {
  const {api,calls} = harness([Response.json({detail:"CORE_FILE_PUBLICATION_PENDING"},{status:409}),
    Response.json({file_id:"f"}),Response.json({authorization_id:"g"}),new Response("bytes")]);
  await api.download("abc","exceptions");
  assert.deepEqual(calls.map(c => c.method || "GET"), ["POST","POST","POST","GET"]);
  assert.deepEqual(calls.map(c => c.url.pathname.split("/").pop()), ["access-authorizations","publish","access-authorizations","exceptions"]);
});

test("authorization failures do not publish or return file content", async () => {
  const {api,calls} = harness([Response.json({detail:"FORBIDDEN"}, {status:403})]);
  await assert.rejects(api.download("abc","report"), {status:403});
  assert.equal(calls.length,1);
});
