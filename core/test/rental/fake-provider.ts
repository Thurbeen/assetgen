import { createHash, randomBytes } from "node:crypto";
import { encode } from "fast-png";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type ChangeOnRequest = { request: string; nth: number; behaviour: Partial<FakeBehaviour> };

export type FakeBehaviour = {
  changes: ChangeOnRequest[];
  forbidden_reads: string[];
  refuse_create?: { status: number; detail: string } | null;
  sold_out: string[];
  refuse_types: string[];
  lost_creates: number;
  lists_nothing: boolean;
  refuse_catalog: number | null;
  start_delay_ms: number;
  never_start: boolean;
  interrupt_on_post?: number;
  interrupt_status: "EXITED" | "ERROR" | "TERMINATED";
  refuse_delete: boolean;
  refuse_deletes: number;
  create_delay_ms: number;
  hold_creates: boolean;
  delete_delay_ms: number;
  read_delay_ms: number;
  prices: Record<string, { secure: number; community: number }>;
  cut_transfers: number;
  cut_input_transfers: number;
  prices_down: boolean;
  ignore_stop_at: boolean;
  stop_early_ms: number;
  billed_share: number;
  silent_posts: number;
  lost_post_answers: number;
  silent_questions: number;
  silent_outputs: number;
  silent_inputs: number;
  inputs_until_silent?: number;
  reset_inputs: number;
  mute_worker: boolean;
  input_bytes_per_ms: number | null;
  output_ms_per_byte: number;
  running: { phase?: string; step?: string; done?: number; of?: number; quiet_seconds?: number; log?: string };
  never_finish: boolean;
  tell_secrets: boolean;
  refuse_secret_delete: boolean;
  lose_secret_answer: boolean;
  worker_port?: number;
};

export type FakePodView = {
  id: string;
  name: string;
  status: string;
  image: string;
  gpu: { id: string; count: number };
  cost: number;
  body: Record<string, unknown>;
};

export type FakeState = {
  pods: FakePodView[];
  requests: { method: string; path: string; status: number }[];
  created: Record<string, unknown>[];
  booted: Record<string, string>[];
  secrets: string[];
  posts: { pod: string; asset: string; stage: string; job_key: string }[];
  completed: { pod: string; asset: string; stage: string; job_key: string }[];
  computed: { pod: string; asset: string; stage: string; sent: number; from: number; to: number }[];
  transfers: { pod: string; job_key: string; file: string; whole: boolean; from: number; to?: number }[];
  inputs: { pod: string; job_key: string; name: string; whole: boolean }[];
};

type FakeJob = {
  job_key: string;
  asset: string;
  stage: string;
  output_dir: string;
  inputs: Record<string, { path: string; sha256: string }>;
  params: {
    sleep_ms?: number;
    samples?: unknown[];
    fail?: string;
    overdue?: boolean;
    device?: object;
    draws?: { output: string }[];
  };
};

type Pod = FakePodView & {
  createdAt: string;
  startedAt: string | null;
  environment?: Record<string, string>;
  ports: string[];
  worker?: Server;
  workerPort?: number;
  jobs: Map<string, { job: FakeJob; doneAt: number }>;
  freeAt: number;
  outputs: Map<string, Buffer>;
  inputs: Map<string, Buffer>;
};

const API_KEY = process.argv[2] ?? "test-key";
const IDLE_CONNECTION_KEPT_MS = 10 * 60 * 1000;
const HOST = "127.0.0.1";
const MAX_TIMER_MS = 2 ** 31 - 1;
const CREATE_FIELDS = new Set([
  "name",
  "image",
  "gpu",
  "cloud",
  "ports",
  "disk",
  "env",
  "mounts",
  "dataCenterIds",
  "stopAt",
  "args",
]);

const behaviour: FakeBehaviour = {
  changes: [],
  forbidden_reads: [],
  sold_out: [],
  refuse_types: [],
  lost_creates: 0,
  lists_nothing: false,
  refuse_catalog: null,
  start_delay_ms: 0,
  never_start: false,
  interrupt_status: "EXITED",
  refuse_delete: false,
  refuse_deletes: 0,
  create_delay_ms: 0,
  hold_creates: false,
  delete_delay_ms: 0,
  read_delay_ms: 0,
  prices: {},
  cut_transfers: 0,
  cut_input_transfers: 0,
  prices_down: false,
  ignore_stop_at: false,
  stop_early_ms: 0,
  billed_share: 1,
  silent_posts: 0,
  lost_post_answers: 0,
  silent_questions: 0,
  silent_outputs: 0,
  silent_inputs: 0,
  reset_inputs: 0,
  mute_worker: false,
  input_bytes_per_ms: null,
  output_ms_per_byte: 0,
  running: {},
  never_finish: false,
  tell_secrets: false,
  refuse_secret_delete: false,
  lose_secret_answer: false,
};
const pods = new Map<string, Pod>();
const secrets = new Map<string, { name: string; value: string }>();
const state: Omit<FakeState, "pods" | "secrets"> = {
  requests: [],
  created: [],
  booted: [],
  posts: [],
  completed: [],
  computed: [],
  transfers: [],
  inputs: [],
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function bytesOf(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request as AsyncIterable<Buffer>) {
    chunks.push(chunk);
    if (behaviour.input_bytes_per_ms) await pause(chunk.length / behaviour.input_bytes_per_ms);
  }
  return Buffer.concat(chunks);
}

function stopReadingEarly(request: IncomingMessage) {
  const early = Number(request.headers["content-length"] ?? 0) / 20;
  let read = 0;
  request.on("data", (chunk: Buffer) => {
    read += chunk.length;
    if (read >= early) request.pause();
  });
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

const bodyOf = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => resolve(text));
  });

const send = (response: ServerResponse, status: number, body?: object, type = "application/json") => {
  if (body === undefined) response.writeHead(status).end();
  else response.writeHead(status, { "content-type": type }).end(JSON.stringify(body));
};

const problem = (response: ServerResponse, status: number, title: string, detail: string, errors?: string[]) =>
  send(response, status, { title, status, detail, ...(errors ? { errors } : {}) }, "application/problem+json");

function stopWorker(pod: Pod) {
  pod.worker?.close();
  pod.worker?.closeAllConnections();
  delete pod.worker;
}

function interrupt(pod: Pod) {
  stopWorker(pod);
  if (behaviour.interrupt_status === "TERMINATED") pods.delete(pod.id);
  else pod.status = behaviour.interrupt_status;
}

const DRAWING_SIDE = 32;

function drawing(name: string): Buffer {
  const shade = createHash("sha256").update(name).digest()[0] ?? 0;
  const rgb = new Uint8Array(DRAWING_SIDE * DRAWING_SIDE * 3);
  for (let y = 0; y < DRAWING_SIDE; y++)
    for (let x = 0; x < DRAWING_SIDE; x++) {
      const subject = x >= 8 && x < 24 && y >= 6 && y < 28;
      rgb.set(subject ? [250, 240, shade] : [10, 20, 30], (y * DRAWING_SIDE + x) * 3);
    }
  return Buffer.from(encode({ width: DRAWING_SIDE, height: DRAWING_SIDE, data: rgb, channels: 3, depth: 8 }));
}

function finishJob(pod: Pod, job: FakeJob): object {
  const identity = { pod: pod.id, asset: job.asset, stage: job.stage, job_key: job.job_key };
  const common = {
    version: 2,
    job_key: job.job_key,
    metrics: {},
    model_revision: "fake-rev",
    tool_versions: {},
    ...(job.params.device ? { device: job.params.device } : {}),
    gpu_samples: job.params.samples ?? [],
  };
  if (behaviour.tell_secrets)
    return { ...common, status: "failed", outputs: {}, error: `the machine said ${pod.environment?.["HF_TOKEN"]}` };
  if (job.params.fail)
    return {
      ...common,
      status: "failed",
      outputs: {},
      error: job.params.fail,
      ...(job.params.overdue ? { overdue: true } : {}),
    };
  const missing = Object.entries(job.inputs ?? {}).find(
    ([name, input]) => sha256(pod.inputs.get(`${job.job_key}/${name}`) ?? Buffer.alloc(0)) !== input.sha256,
  );
  if (missing) return { ...common, status: "failed", outputs: {}, error: `the input ${missing[0]} is not on the pod` };
  const files = job.params.draws?.map((draw) => draw.output) ?? ["made.txt"];
  const outputs: Record<string, string> = {};
  for (const file of files) {
    const bytes =
      file === "made.txt"
        ? Buffer.from(`${job.stage} of ${job.asset} on a rented GPU`)
        : drawing(`${job.asset}/${file}`);
    pod.outputs.set(`${job.job_key}/${file}`, bytes);
    outputs[file] = createHash("sha256").update(bytes).digest("hex");
  }
  if (!state.completed.some((done) => done.job_key === job.job_key && done.pod === pod.id))
    state.completed.push(identity);
  return { ...common, status: "ok", outputs };
}

async function sendByteByByte(response: ServerResponse, bytes: Buffer, msPerByte: number) {
  for (const byte of bytes) {
    response.write(Buffer.of(byte));
    await pause(msPerByte);
  }
  response.end();
}

function sendOutput(pod: Pod, response: ServerResponse, jobKey: string, file: string) {
  const bytes = pod.outputs.get(`${jobKey}/${decodeURIComponent(file)}`);
  if (!bytes) return send(response, 404, { error: "no such output" });
  if (behaviour.silent_outputs > 0) {
    behaviour.silent_outputs -= 1;
    response.writeHead(200, { "content-type": "application/octet-stream" });
    response.write(bytes.subarray(0, 1));
    return;
  }
  const whole = state.transfers.filter((transfer) => !transfer.whole).length >= behaviour.cut_transfers;
  const transfer: FakeState["transfers"][number] = { pod: pod.id, job_key: jobKey, file, whole, from: Date.now() };
  state.transfers.push(transfer);
  response.on("finish", () => (transfer.to = Date.now()));
  response.writeHead(200, { "content-type": "application/octet-stream" });
  if (behaviour.output_ms_per_byte > 0) return sendByteByByte(response, bytes, behaviour.output_ms_per_byte);
  response.end(whole ? bytes : bytes.subarray(0, bytes.length / 2));
}

async function receiveInput(
  pod: Pod,
  request: IncomingMessage,
  response: ServerResponse,
  jobKey: string,
  name: string,
) {
  const goesSilent = state.inputs.length >= (behaviour.inputs_until_silent ?? Infinity);
  if (behaviour.silent_inputs > 0 || goesSilent) {
    behaviour.silent_inputs -= 1;
    state.inputs.push({ pod: pod.id, job_key: jobKey, name, whole: false });
    return stopReadingEarly(request);
  }
  if (behaviour.reset_inputs > 0) {
    behaviour.reset_inputs -= 1;
    return request.socket.destroy();
  }
  const bytes = await bytesOf(request);
  const whole = state.inputs.filter((input) => !input.whole).length >= behaviour.cut_input_transfers;
  const kept = whole ? bytes : bytes.subarray(0, bytes.length / 2);
  state.inputs.push({ pod: pod.id, job_key: jobKey, name, whole });
  pod.inputs.set(`${jobKey}/${name}`, kept);
  send(response, 200, { sha256: sha256(kept), bytes: kept.length });
}

function workerOf(pod: Pod): Server {
  let probed = false;
  return createServer(async (request, response) => {
    if (behaviour.mute_worker && probed) return;
    probed = true;
    const input = request.url?.match(/^\/jobs\/([^/]+)\/inputs\/(.+)$/);
    if (request.method === "PUT" && input)
      return receiveInput(pod, request, response, input[1] ?? "", decodeURIComponent(input[2] ?? ""));
    if (request.method === "POST" && request.url === "/jobs") {
      const job = JSON.parse(await bodyOf(request)) as FakeJob;
      if (behaviour.silent_posts > 0) {
        behaviour.silent_posts -= 1;
        return;
      }
      const { asset, stage } = job;
      const sent = Date.now();
      const from = Math.max(sent, pod.freeAt);
      const to = from + (job.params.sleep_ms ?? 0);
      state.posts.push({ pod: pod.id, asset, stage, job_key: job.job_key });
      state.computed.push({ pod: pod.id, asset, stage, sent, from, to });
      if (behaviour.interrupt_on_post === state.posts.length)
        setTimeout(() => interrupt(pod), (from + to) / 2 - Date.now());
      pod.freeAt = to;
      pod.jobs.set(job.job_key, { job, doneAt: to });
      if (behaviour.lost_post_answers > 0) {
        behaviour.lost_post_answers -= 1;
        return;
      }
      return send(response, 202, { job_key: job.job_key });
    }
    if (request.method === "DELETE") return send(response, 200, {});
    const output = request.url?.match(/^\/jobs\/([^/]+)\/outputs\/(.+)$/);
    if (request.method === "GET" && output) return sendOutput(pod, response, output[1] ?? "", output[2] ?? "");
    if (behaviour.silent_questions > 0 && state.posts.length > 0) {
      behaviour.silent_questions -= 1;
      return;
    }
    const known = pod.jobs.get(request.url?.replace("/jobs/", "") ?? "");
    if (!known) return send(response, 404, { error: "no such job" });
    if (behaviour.never_finish || Date.now() < known.doneAt)
      return send(response, 202, {
        job_key: known.job.job_key,
        ...behaviour.running,
      });
    send(response, 200, finishJob(pod, known.job));
  });
}

const SECRET_REFERENCE = /^\{\{ RUNPOD_SECRET_(.+) \}\}$/;

function environmentOf(pod: Pod): Record<string, string> {
  const resolved = Object.entries((pod.body["env"] ?? {}) as Record<string, string>).map(([variable, value]) => {
    const name = SECRET_REFERENCE.exec(value)?.[1];
    return [variable, name ? ([...secrets.values()].find((secret) => secret.name === name)?.value ?? "") : value];
  });
  return Object.fromEntries(resolved);
}

function start(pod: Pod) {
  if (!pods.has(pod.id) || pod.status !== "PROVISIONING") return;
  pod.environment = environmentOf(pod);
  state.booted.push(pod.environment);
  const worker = workerOf(pod);
  worker.listen(0, HOST, () => {
    pod.worker = worker;
    pod.workerPort = (worker.address() as AddressInfo).port;
    pod.status = "RUNNING";
    pod.startedAt = new Date().toISOString();
  });
}

function addPod(body: Record<string, unknown>): Pod {
  const gpu = body["gpu"] as { id: string; count?: number };
  const count = gpu.count ?? 1;
  const cloud = body["cloud"] === "COMMUNITY" ? "community" : "secure";
  const pod: Pod = {
    id: randomBytes(5).toString("hex"),
    name: body["name"] as string,
    status: "PROVISIONING",
    image: body["image"] as string,
    gpu: { id: gpu.id, count },
    cost: Number(((behaviour.prices[gpu.id]?.[cloud] ?? 0) * count * behaviour.billed_share).toFixed(4)),
    body,
    createdAt: new Date().toISOString(),
    startedAt: null,
    ports: (body["ports"] as string[] | undefined) ?? [],
    jobs: new Map(),
    freeAt: 0,
    outputs: new Map(),
    inputs: new Map(),
  };
  pods.set(pod.id, pod);
  if (!behaviour.never_start) setTimeout(() => start(pod), behaviour.start_delay_ms);
  if (body["stopAt"] !== undefined && !behaviour.ignore_stop_at)
    setTimeout(
      () => {
        stopWorker(pod);
        pod.status = "EXITED";
      },
      Math.min(Date.parse(String(body["stopAt"])) - behaviour.stop_early_ms - Date.now(), MAX_TIMER_MS),
    ).unref();
  return pod;
}

function podDocument(pod: Pod, withRuntime: boolean) {
  const ports = pod.ports.map((port) => ({
    private: Number(port.split("/")[0]),
    public: behaviour.worker_port ?? pod.workerPort ?? null,
    type: port.split("/")[1] ?? "tcp",
    ip: HOST,
  }));
  return {
    id: pod.id,
    name: pod.name,
    status: pod.status,
    actions: ["terminate"],
    image: pod.image,
    gpu: { ...pod.gpu, vcpuCount: 8, memory: 32 },
    cloud: "SECURE",
    cost: pod.cost,
    ports: pod.ports,
    env: {},
    createdAt: pod.createdAt,
    startedAt: pod.startedAt,
    stopAt: behaviour.ignore_stop_at ? null : (pod.body["stopAt"] ?? null),
    runtime:
      withRuntime && pod.status === "RUNNING"
        ? { uptime: 1, gpus: [], cpu: { util: 0 }, memory: { util: 0 }, ports }
        : null,
  };
}

function createProblems(body: Record<string, unknown>): string[] {
  const problems = Object.keys(body)
    .filter((field) => !CREATE_FIELDS.has(field))
    .map((field) => `${field}: unknown field`);
  if (typeof body["name"] !== "string" || body["name"] === "") problems.push("name: required");
  if (typeof body["image"] !== "string") problems.push("image: required unless templateId is set");
  const gpu = body["gpu"] as { id?: unknown } | undefined;
  if (typeof gpu?.id !== "string") problems.push("gpu.id: required");
  if (body["stopAt"] !== undefined && !(Date.parse(String(body["stopAt"])) > Date.now()))
    problems.push("stopAt: must be in the future");
  return problems;
}

function listPage(url: URL) {
  const limit = Number(url.searchParams.get("limit") ?? 1000);
  const from = Number(url.searchParams.get("cursor") ?? 0);
  const all = behaviour.lists_nothing ? [] : [...pods.values()];
  const next = from + limit < all.length ? String(from + limit) : null;
  return {
    pods: all.slice(from, from + limit).map((pod) => podDocument(pod, false)),
    pagination: { nextCursor: next, hasNextPage: next !== null },
  };
}

function applyChangesDueAt(request: string) {
  for (const change of behaviour.changes)
    if (change.request === request && --change.nth === 0) Object.assign(behaviour, change.behaviour);
}

async function api(request: IncomingMessage, response: ServerResponse, url: URL) {
  if (request.headers.authorization !== `Bearer ${API_KEY}`)
    return problem(response, 401, "Unauthorized", "missing or invalid API key");
  const path = url.pathname.replace(/^\/v2/, "");
  if (request.method === "GET" && behaviour.forbidden_reads.some((area) => path.startsWith(area)))
    return problem(response, 403, "Forbidden", `this token may not read ${path}`);
  applyChangesDueAt(`${request.method} ${decodeURIComponent(path)}`);
  const podId = path.match(/^\/pods\/([^/]+)$/)?.[1];
  const gpuId = path.match(/^\/catalog\/gpus\/([^/]+)$/)?.[1];
  if (gpuId && behaviour.refuse_catalog !== null)
    return problem(response, behaviour.refuse_catalog, "Refused", "slow down");
  if (request.method === "POST" && path === "/pods") {
    const body = JSON.parse(await bodyOf(request)) as Record<string, unknown>;
    const problems = createProblems(body);
    if (problems.length)
      return problem(response, 422, "Unprocessable Entity", "the body does not match the contract", problems);
    await new Promise((resolve) => setTimeout(resolve, behaviour.create_delay_ms));
    while (behaviour.hold_creates) await new Promise((resolve) => setTimeout(resolve, 20));
    if (behaviour.sold_out.includes((body["gpu"] as { id: string }).id))
      return problem(response, 400, "Bad Request", "There are no longer any instances available");
    if (behaviour.refuse_types.includes((body["gpu"] as { id: string }).id))
      return problem(response, 400, "Bad Request", "this GPU type has no machine with that much memory");
    if (behaviour.refuse_create)
      return problem(response, behaviour.refuse_create.status, "Refused", behaviour.refuse_create.detail);
    state.created.push(body);
    const pod = addPod(body);
    if (behaviour.lost_creates > 0) {
      behaviour.lost_creates -= 1;
      return problem(response, 504, "Gateway Timeout", "no answer in time");
    }
    return send(response, 201, podDocument(pod, false));
  }
  if (request.method === "POST" && path === "/account/secrets") {
    const { name, value } = JSON.parse(await bodyOf(request)) as { name: string; value: string };
    if (!/^[a-zA-Z_][a-zA-Z0-9_.\-/]*$/.test(name) || /^runpod/i.test(name))
      return problem(response, 422, "Unprocessable Entity", `${name} is not a name for the secret ${value}`);
    const id = randomBytes(6).toString("hex");
    secrets.set(id, { name, value });
    if (behaviour.lose_secret_answer) return problem(response, 500, "Internal Server Error", `${value} may be kept`);
    return send(response, 201, { id, name, createdAt: new Date().toISOString() });
  }
  const secretId = path.match(/^\/account\/secrets\/([^/]+)$/)?.[1];
  if (request.method === "GET" && path === "/account/secrets") {
    const asked = url.searchParams.get("name")?.toLowerCase();
    const listed = [...secrets].map(([id, { name }]) => ({ id, name, createdAt: new Date().toISOString() }));
    return send(response, 200, { secrets: listed.filter(({ name }) => !asked || name.toLowerCase() === asked) });
  }
  if (request.method === "DELETE" && secretId && behaviour.refuse_secret_delete)
    return problem(response, 500, "Internal Server Error", "try again");
  if (request.method === "DELETE" && secretId)
    return secrets.delete(secretId) ? send(response, 204) : problem(response, 404, "Not Found", "resource not found");
  if (request.method === "GET" && path === "/pods") return send(response, 200, listPage(url));
  if (request.method === "GET" && podId) {
    await new Promise((resolve) => setTimeout(resolve, behaviour.read_delay_ms));
    const pod = pods.get(podId);
    return pod
      ? send(response, 200, podDocument(pod, true))
      : problem(response, 404, "Not Found", "resource not found");
  }
  if (request.method === "DELETE" && podId) {
    const pod = pods.get(podId);
    if (!pod) return problem(response, 404, "Not Found", "resource not found");
    if (behaviour.refuse_deletes > 0) {
      behaviour.refuse_deletes -= 1;
      return problem(response, 500, "Internal Server Error", "the fake refuses to delete once");
    }
    if (behaviour.refuse_delete) return problem(response, 500, "Internal Server Error", "the fake refuses to delete");
    await new Promise((resolve) => setTimeout(resolve, behaviour.delete_delay_ms));
    stopWorker(pod);
    pods.delete(podId);
    return send(response, 204);
  }
  if (request.method === "GET" && path === "/catalog/gpus")
    return send(
      response,
      200,
      Object.entries(behaviour.prices).map(([id, price]) => ({ id, name: id, memory: 24, price })),
    );
  if (request.method === "GET" && gpuId) {
    const id = decodeURIComponent(gpuId);
    if (behaviour.prices_down) return problem(response, 503, "Service Unavailable", "try again");
    const price = behaviour.prices[id];
    return price
      ? send(response, 200, { id, name: id, manufacturer: "NVIDIA", memory: 24, secure: true, community: true, price })
      : problem(response, 404, "Not Found", "resource not found");
  }
  problem(response, 404, "Not Found", "resource not found");
}

async function control(request: IncomingMessage, response: ServerResponse, path: string) {
  if (path === "/_fake/state") {
    const view: FakeState = {
      ...state,
      secrets: [...secrets.values()].map(({ name }) => name),
      pods: [...pods.values()].map(({ id, name, status, image, gpu, cost, body }) => ({
        id,
        name,
        status,
        image,
        gpu,
        cost,
        body,
      })),
    };
    return send(response, 200, view);
  }
  if (path === "/_fake/behaviour") {
    Object.assign(behaviour, JSON.parse(await bodyOf(request)));
    return send(response, 200, behaviour);
  }
  if (path === "/_fake/pods")
    return send(
      response,
      201,
      podDocument(addPod(JSON.parse(await bodyOf(request)) as Record<string, unknown>), false),
    );
  send(response, 404, { error: "no such control" });
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${HOST}`);
  if (url.pathname.startsWith("/_fake/")) return control(request, response, url.pathname);
  const record = { method: request.method ?? "", path: `${url.pathname}${url.search}`, status: 0 };
  state.requests.push(record);
  response.on("finish", () => (record.status = response.statusCode));
  await api(request, response, url);
});

server.keepAliveTimeout = IDLE_CONNECTION_KEPT_MS;
server.listen(0, HOST, () => console.log(JSON.stringify({ port: (server.address() as AddressInfo).port })));
