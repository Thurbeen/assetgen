const inFlight = new Map<string, Promise<Response>>();

async function readWhole(url: string): Promise<Response> {
  const res = await fetch(url);
  const { status, statusText, headers } = res;
  return new Response(await res.arrayBuffer(), { status, statusText, headers });
}

export async function readShared(url: string): Promise<Response> {
  const known = inFlight.get(url);
  if (known) return (await known).clone();
  const reading = readWhole(url);
  inFlight.set(url, reading);
  try {
    return (await reading).clone();
  } finally {
    if (inFlight.get(url) === reading) inFlight.delete(url);
  }
}

export const forgetReads = () => inFlight.clear();

export const post = (url: string, init: RequestInit): Promise<Response> => fetch(url, init).finally(forgetReads);
