import Type, { type Static, type TSchema } from "typebox";
import { ContractError, parse } from "../contract.ts";
import {
  type Adapter,
  type GpuOffer,
  type Instance,
  type InstanceRequest,
  type InstanceStatus,
  type Provider,
  OutOfStock,
  ProviderError,
  type ProviderOptions,
} from "./provider.ts";
import type { Cloud } from "./schema.ts";

export const RUNPOD_BASE_URL = "https://api.runpod.io/v2";
export const RUNPOD_API_KEY_VARIABLE = "RUNPOD_API_KEY";

const REQUEST_TIMEOUT_MS = 30_000;
const MIB_PER_GB = 1024;
const DEFAULT_PAGE_SIZE = 1000;
const NOT_FOUND = 404;
const ERROR_TAIL_CHARACTERS = 500;

const STATUS: Record<string, InstanceStatus> = {
  PROVISIONING: "starting",
  STARTING: "starting",
  RUNNING: "running",
  EXITED: "stopped",
  ERROR: "failed",
  TERMINATED: "deleted",
};

const Port = Type.Object({
  private: Type.Integer(),
  public: Type.Union([Type.Integer(), Type.Null()]),
  ip: Type.Union([Type.String(), Type.Null()]),
});

const Pod = Type.Object({
  id: Type.String({ minLength: 1 }),
  name: Type.String(),
  status: Type.Enum(Object.keys(STATUS)),
  cost: Type.Number({ minimum: 0 }),
  createdAt: Type.String(),
  stopAt: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  runtime: Type.Optional(Type.Union([Type.Object({ ports: Type.Optional(Type.Array(Port)) }), Type.Null()])),
});

const SecretList = Type.Object({
  secrets: Type.Array(Type.Object({ id: Type.String({ minLength: 1 }), name: Type.String() })),
});

const ListedPod = Type.Object({ id: Type.String({ minLength: 1 }), name: Type.String() });

const PodList = Type.Object({
  pods: Type.Array(ListedPod),
  pagination: Type.Object({ nextCursor: Type.Union([Type.String(), Type.Null()]), hasNextPage: Type.Boolean() }),
});

const GpuType = Type.Object({
  id: Type.String(),
  price: Type.Object({ secure: Type.Number({ minimum: 0 }), community: Type.Number({ minimum: 0 }) }),
});

const CatalogGpu = Type.Object({ id: Type.String({ minLength: 1 }), memory: Type.Number({ minimum: 0 }) });

const SECRETS = "/account/secrets";
const NO_STOCK = /\bno (longer any )?instances (currently )?available|machine does not have the resources to deploy/i;

export type RunpodOptions = ProviderOptions & { pageSize?: number };

function instanceOf(pod: Static<typeof Pod>): Instance {
  const endpoints: Record<number, string> = {};
  for (const port of pod.runtime?.ports ?? [])
    if (port.public !== null && port.ip !== null) endpoints[port.private] = `http://${port.ip}:${port.public}`;
  return {
    id: pod.id,
    name: pod.name,
    status: STATUS[pod.status] ?? "failed",
    pricePerHour: pod.cost,
    createdAt: pod.createdAt,
    stopAt: pod.stopAt ?? null,
    endpoints,
  };
}

function listedInstanceOf(listed: Static<typeof ListedPod>): Instance {
  try {
    return instanceOf(parse(Pod, listed, "a listed pod"));
  } catch (error) {
    if (!(error instanceof ContractError)) throw error;
    return {
      id: listed.id,
      name: listed.name,
      status: "failed",
      pricePerHour: 0,
      createdAt: "",
      stopAt: null,
      endpoints: {},
    };
  }
}

const createBody = ({
  name,
  image,
  gpuType,
  gpuCount,
  port,
  stopAt,
  command,
  minRamGb,
  minCuda,
  diskGb,
  cloud,
  volume,
  env,
}: InstanceRequest) => ({
  name,
  image,
  gpu: {
    id: gpuType,
    count: gpuCount,
    ...(minRamGb === undefined ? {} : { minRamPerGpu: Math.ceil(minRamGb / gpuCount) }),
    ...(minCuda === undefined ? {} : { minCudaVersion: minCuda }),
  },
  ports: [`${port}/tcp`],
  stopAt,
  ...(command === undefined ? {} : { args: JSON.stringify({ cmd: command }) }),
  ...(cloud === undefined ? {} : { cloud }),
  ...(diskGb === undefined ? {} : { disk: diskGb }),
  ...(env === undefined ? {} : { env }),
  ...(volume === undefined ? {} : { mounts: { network: [{ volumeId: volume.id, path: volume.path }] } }),
});

export function runpod(options: RunpodOptions): Provider {
  const base = options.baseUrl.replace(/\/+$/, "");
  const send = options.fetch ?? fetch;

  const asProviderError = (error: unknown): never => {
    throw error instanceof ProviderError
      ? error
      : new ProviderError(`a request to RunPod at ${base} did not complete: ${(error as Error).message}`);
  };

  const guarded =
    <Args extends unknown[], Result>(ask: (...args: Args) => Promise<Result>) =>
    (...args: Args): Promise<Result> =>
      ask(...args).catch(asProviderError);

  async function call(method: string, path: string, body?: object): Promise<Response> {
    const url = `${base}${path}`;
    try {
      return await send(url, {
        method,
        headers: { authorization: `Bearer ${options.apiKey}`, ...(body ? { "content-type": "application/json" } : {}) },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      const cause = (error as Error).cause;
      throw new ProviderError(
        `cannot reach RunPod at ${url}: ${cause instanceof Error ? cause.message : (error as Error).message}`,
      );
    }
  }

  async function refusal(method: string, path: string, response: Response): Promise<ProviderError> {
    const text = (await response.text()).slice(-ERROR_TAIL_CHARACTERS);
    let said = text;
    try {
      const problem = JSON.parse(text) as { detail?: unknown; title?: unknown; errors?: unknown };
      said =
        [problem.title, problem.detail, ...(Array.isArray(problem.errors) ? problem.errors : [])]
          .filter((part) => typeof part === "string")
          .join(": ") || text;
    } catch {}
    const Refused = method === "POST" && path === "/pods" && NO_STOCK.test(said) ? OutOfStock : ProviderError;
    return new Refused(`RunPod answered ${response.status} to ${method} ${path}: ${said}`, response.status);
  }

  async function read<Schema extends TSchema>(
    schema: Schema,
    method: string,
    path: string,
    response: Response,
  ): Promise<Static<Schema>> {
    if (!response.ok) throw await refusal(method, path, response);
    const text = await response.text();
    try {
      return parse(schema, JSON.parse(text), `${method} ${path}`);
    } catch (error) {
      if (error instanceof ContractError)
        throw new ProviderError(`RunPod's answer is not the published one: ${error.message}`);
      throw new ProviderError(
        `RunPod answered ${method} ${path} with a body that is not JSON: ${text.slice(-ERROR_TAIL_CHARACTERS)}`,
      );
    }
  }

  return {
    name: "runpod",

    secrets: {
      create: guarded(async (name: string, value: string) => {
        const response = await call("POST", SECRETS, { name, value });
        if (!response.ok)
          throw new ProviderError(`RunPod answered ${response.status} to POST ${SECRETS}`, response.status);
      }),
      delete: guarded(async (name: string) => {
        const listed = `${SECRETS}?name=${encodeURIComponent(name)}`;
        const { secrets } = await read(SecretList, "GET", listed, await call("GET", listed));
        for (const { id } of secrets.filter((secret) => secret.name === name)) {
          const path = `${SECRETS}/${encodeURIComponent(id)}`;
          const response = await call("DELETE", path);
          if (!response.ok && response.status !== NOT_FOUND) throw await refusal("DELETE", path, response);
        }
      }),
      reference: (name: string) => `{{ RUNPOD_SECRET_${name} }}`,
    },

    createInstance: guarded(async (request: InstanceRequest) =>
      instanceOf(await read(Pod, "POST", "/pods", await call("POST", "/pods", createBody(request)))),
    ),

    getInstance: guarded(async (id: string) => {
      const path = `/pods/${encodeURIComponent(id)}`;
      const response = await call("GET", path);
      return response.status === NOT_FOUND ? undefined : instanceOf(await read(Pod, "GET", path, response));
    }),

    listInstances: guarded(async () => {
      const instances: Instance[] = [];
      let cursor: string | null = null;
      for (;;) {
        const path: string = `/pods?limit=${options.pageSize ?? DEFAULT_PAGE_SIZE}${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
        const page: Static<typeof PodList> = await read(PodList, "GET", path, await call("GET", path));
        instances.push(...page.pods.map(listedInstanceOf));
        if (!page.pagination.hasNextPage || page.pagination.nextCursor === null) return instances;
        cursor = page.pagination.nextCursor;
      }
    }),

    deleteInstance: guarded(async (id: string) => {
      const path = `/pods/${encodeURIComponent(id)}`;
      const response = await call("DELETE", path);
      if (!response.ok && response.status !== NOT_FOUND) throw await refusal("DELETE", path, response);
    }),

    priceOf: guarded(async (gpuType: string, cloud: Cloud) => {
      const path = `/catalog/gpus/${encodeURIComponent(gpuType)}`;
      const { price } = await read(GpuType, "GET", path, await call("GET", path));
      return cloud === "COMMUNITY" ? price.community : price.secure;
    }),

    gpuTypes: guarded(async (minVramMib: number): Promise<GpuOffer[]> => {
      const path = "/catalog/gpus";
      const listed = await read(Type.Array(CatalogGpu), "GET", path, await call("GET", path));
      return listed
        .map((gpu) => ({ id: gpu.id, vramMib: gpu.memory * MIB_PER_GB }))
        .filter((gpu) => gpu.vramMib >= minVramMib);
    }),

    verify: guarded(async () => {
      const pods = "/pods?limit=1";
      await read(PodList, "GET", pods, await call("GET", pods));
      const refusalOf = async (path: string) => {
        const response = await call("GET", path);
        return response.ok ? undefined : await refusal("GET", path, response);
      };
      const catalogue = await refusalOf("/catalog/gpus");
      const secrets = await refusalOf(`${SECRETS}?name=thurcast`);
      if (catalogue)
        throw new ProviderError(
          [catalogue, ...(secrets ? [secrets] : [])].map(({ message }) => message).join("; "),
          catalogue.status,
        );
      return [
        `RunPod at ${base} accepted the key`,
        ...(secrets ? [`it cannot read secrets, so a worker with a secret cannot run: ${secrets.message}`] : []),
        "only a run shows whether it may create and delete pods and secrets",
      ].join("; ");
    }),
  };
}

export const RUNPOD_ADAPTER: Adapter = {
  id: "runpod",
  label: "RunPod",
  baseUrl: RUNPOD_BASE_URL,
  keyVariable: RUNPOD_API_KEY_VARIABLE,
  create: runpod,
};
