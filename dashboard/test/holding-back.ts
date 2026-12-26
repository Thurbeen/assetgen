import { once } from "node:events";
import { createServer, request, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export async function holdingBack(
  port: number,
  held: Set<string>,
  asked: string[],
  streams: Set<ServerResponse>,
): Promise<{
  front: Server;
  base: string;
  release: (path: string) => void;
  isHolding: (path: string) => boolean;
}> {
  let waiting: { path: string; answer: () => void }[] = [];
  const release = (path: string) => {
    held.delete(path);
    const released = waiting.filter((one) => one.path === path);
    waiting = waiting.filter((one) => one.path !== path);
    for (const { answer } of released) answer();
  };
  const front = createServer((req, res) => {
    const path = (req.url ?? "").replace(/^\/p\/demo/, "").split("?")[0] ?? "";
    asked.push(path);
    if (path === "/events") {
      streams.add(res);
      res.on("close", () => streams.delete(res));
    }
    const answer = () => {
      const headers = { ...req.headers, host: `127.0.0.1:${port}` };
      const onward = request({ port, host: "127.0.0.1", path: req.url, method: req.method, headers }, (given) => {
        res.writeHead(given.statusCode ?? 502, given.headers);
        given.pipe(res);
      });
      onward.on("error", () => res.destroy());
      res.on("close", () => onward.destroy());
      req.pipe(onward);
    };
    if (held.has(path)) waiting.push({ path, answer });
    else answer();
  });
  front.listen(0, "127.0.0.1");
  await once(front, "listening");
  const isHolding = (path: string) => waiting.some((one) => one.path === path);
  return { front, release, isHolding, base: `http://127.0.0.1:${(front.address() as AddressInfo).port}` };
}
