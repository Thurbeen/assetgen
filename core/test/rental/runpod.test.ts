import assert from "node:assert/strict";
import { test } from "node:test";
import { ProviderError } from "../../src/rental/provider.ts";
import { runpod } from "../../src/rental/runpod.ts";
import { SECRET_TOOL_VARIABLE } from "../../src/rental/keychain.ts";
import { providerBaseUrl, providerFor, RUNPOD_API_KEY_VARIABLE, RUNPOD_BASE_URL } from "../../src/rental/settings.ts";
import { RTX_4090, startProvider } from "./support.ts";

const request = {
  name: "thurcast-test",
  image: "ghcr.io/example/shape:1",
  gpuType: RTX_4090,
  gpuCount: 1,
  port: 8188,
  stopAt: new Date(Date.now() + 3_600_000).toISOString(),
};

async function untilRunning(provider: ReturnType<typeof runpod>, id: string) {
  for (;;) {
    const instance = await provider.getInstance(id);
    if (instance?.status === "running") return instance;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("the adapter creates, gets, lists and deletes an instance over the published contract", async (t) => {
  const fake = await startProvider(t);
  const provider = runpod({ baseUrl: fake.url, apiKey: "test-key" });

  const created = await provider.createInstance(request);
  assert.equal(created.status, "starting");
  assert.equal(created.pricePerHour, 0.89);
  const running = await untilRunning(provider, created.id);
  assert.match(running.endpoints[8188] ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual(
    (await provider.listInstances()).map((instance) => instance.name),
    ["thurcast-test"],
  );

  await provider.deleteInstance(created.id);
  await provider.deleteInstance(created.id);
  assert.equal(await provider.getInstance(created.id), undefined);
  assert.deepEqual(await provider.listInstances(), []);
});

test("the adapter follows the list's cursor to the last page", async (t) => {
  const fake = await startProvider(t);
  const provider = runpod({ baseUrl: fake.url, apiKey: "test-key", pageSize: 2 });
  for (const name of ["a", "b", "c", "d", "e"]) await provider.createInstance({ ...request, name });
  assert.deepEqual(
    (await provider.listInstances()).map((instance) => instance.name),
    ["a", "b", "c", "d", "e"],
  );
  assert.equal((await fake.state()).requests.filter((sent) => sent.method === "GET").length, 3);
});

const keyTest = async (t: Parameters<typeof startProvider>[0], forbidden: string[], apiKey = "test-key") =>
  runpod({ baseUrl: (await startProvider(t, { forbidden_reads: forbidden })).url, apiKey }).verify();

test("the key test refuses a key that cannot read the catalogue, and names the secrets it cannot read too", async (t) => {
  await assert.rejects(
    keyTest(t, ["/catalog", "/account/secrets"]),
    (error: unknown) =>
      error instanceof ProviderError &&
      error.status === 403 &&
      /may not read \/catalog\/gpus/.test(error.message) &&
      /may not read \/account\/secrets/.test(error.message),
  );
});

test("the key test accepts a key without access to secrets and says which runs it cannot do", async (t) => {
  assert.match(await keyTest(t, ["/account/secrets"]), /accepted the key.*cannot read secrets.*worker with a secret/);
  assert.doesNotMatch(await keyTest(t, []), /cannot read secrets/);
});

test("the key test reports a wrong key once", async (t) => {
  await assert.rejects(keyTest(t, [], "wrong"), (error: unknown) => (error as Error).message.split("401").length === 2);
});

test("the adapter reads the price of one GPU of a type for the cloud it is asked about", async (t) => {
  const fake = await startProvider(t);
  const provider = runpod({ baseUrl: fake.url, apiKey: "test-key" });
  assert.equal(await provider.priceOf(RTX_4090, "SECURE"), 0.89);
  assert.equal(await provider.priceOf(RTX_4090, "COMMUNITY"), 0.5);
  await assert.rejects(provider.priceOf("NVIDIA Nothing", "SECURE"), /404.*resource not found/);
});

test("a refusal carries the status and the provider's own words", async (t) => {
  const fake = await startProvider(t, {
    refuse_create: { status: 400, detail: "this GPU could not be placed" },
  });
  const provider = runpod({ baseUrl: fake.url, apiKey: "test-key" });
  await assert.rejects(
    provider.createInstance(request),
    (error: unknown) =>
      error instanceof ProviderError && error.status === 400 && /could not be placed/.test(error.message),
  );
  await assert.rejects(runpod({ baseUrl: fake.url, apiKey: "wrong" }).listInstances(), /401/);
});

test("a provider that cannot be reached is a provider error that says where", async () => {
  await assert.rejects(
    runpod({ baseUrl: "http://127.0.0.1:9/v2", apiKey: "k" }).listInstances(),
    (error: unknown) => error instanceof ProviderError && /127\.0\.0\.1:9/.test(error.message),
  );
});

test("a body that is not the published pod is refused with the field named", async (t) => {
  const fake = await startProvider(t);
  const answer = (body: object) => async () =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const provider = runpod({
    baseUrl: fake.url,
    apiKey: "k",
    fetch: answer({ id: "p1", name: "n", status: "DANCING", cost: 1, createdAt: "2026-12-16T10:00:00Z" }),
  });
  await assert.rejects(provider.getInstance("p1"), /\/status/);
});

test("no base URL resolves to RunPod unless rentals are enabled", () => {
  assert.equal(RUNPOD_BASE_URL, "https://api.runpod.io/v2");
  assert.equal(providerBaseUrl(undefined), undefined);
  assert.equal(providerBaseUrl({}), undefined);
  assert.equal(providerBaseUrl({ enabled: false, ceiling: 50 }), undefined);
  assert.equal(providerBaseUrl({ enabled: false, baseUrl: "http://127.0.0.1:1/v2" }), undefined);
  assert.equal(providerBaseUrl({ enabled: true }), RUNPOD_BASE_URL);
  assert.equal(providerBaseUrl({ enabled: true, baseUrl: "http://127.0.0.1:1/v2" }), "http://127.0.0.1:1/v2");
});

test("no provider is made while rentals are disabled, have no ceiling or have no key, and each message names what is missing", () => {
  const env = { [RUNPOD_API_KEY_VARIABLE]: "k" };
  assert.throws(() => providerFor(undefined, env), /rentals\.enabled/);
  assert.throws(() => providerFor({ enabled: false, ceiling: 5 }, env), /rentals\.enabled/);
  assert.throws(() => providerFor({ enabled: true }, env), /rentals\.ceiling/);
  assert.throws(
    () => providerFor({ enabled: true, ceiling: 5 }, { [SECRET_TOOL_VARIABLE]: "/nonexistent/secret-tool" }),
    /RUNPOD_API_KEY/,
  );
  assert.equal(providerFor({ enabled: true, ceiling: 5, baseUrl: "http://127.0.0.1:1/v2" }, env).name, "runpod");
});

test("an answer whose body cannot be read is a provider error too", async () => {
  const broken = async () => {
    const response = new Response("{}", { status: 201 });
    Object.defineProperty(response, "text", { value: () => Promise.reject(new TypeError("terminated")) });
    return response;
  };
  const provider = runpod({ baseUrl: "http://127.0.0.1:1/v2", apiKey: "k", fetch: broken });
  await assert.rejects(
    provider.createInstance(request),
    (error: unknown) => error instanceof ProviderError && /terminated/.test(error.message),
  );
});

test("a pod of someone else that is not the published shape does not break the list", async () => {
  const pods = [
    {
      id: "p1",
      name: "thurcast-ours",
      status: "RUNNING",
      cost: 0.89,
      createdAt: "2026-12-16T10:00:00Z",
      runtime: null,
    },
    { id: "p2", name: "someone-elses", status: "HIBERNATING" },
  ];
  const answer = async () =>
    new Response(JSON.stringify({ pods, pagination: { nextCursor: null, hasNextPage: false } }), { status: 200 });
  const listed = await runpod({ baseUrl: "http://127.0.0.1:1/v2", apiKey: "k", fetch: answer }).listInstances();
  assert.deepEqual(
    listed.map(({ id, name, status }) => ({ id, name, status })),
    [
      { id: "p1", name: "thurcast-ours", status: "running" },
      { id: "p2", name: "someone-elses", status: "failed" },
    ],
  );
});
