import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useEnvProxyForFetch } from "../proxy";

/**
 * Node の組み込み `fetch`。
 *
 * テストの共通設定（`src/__tests__/no-network.ts`）は各テストの前に `globalThis.fetch` を
 * 塞ぐ。ここで確かめたいのは組み込みの `fetch` が差し替えた接続先を使うことなので、
 * 塞がれる前のモジュール読み込み時に控える。通信先はこのテストが立てるループバックの
 * サーバーだけで、外部のネットワークには出ない。
 */
const nativeFetch = globalThis.fetch;

const PROXY_ENV = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
];

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("expected a TCP address");
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

/**
 * `CONNECT` で受けた宛先（`host:port`）を記録し、宛先との間で通信を中継するプロキシ。
 * undici のプロキシは、宛先が `http://` でも `CONNECT` でトンネルを張ってから送る。
 */
function createTunnelProxy(seen: string[]): Server {
  const proxy = createServer((_, res) => {
    res.writeHead(405).end();
  });
  proxy.on("connect", (req, clientSocket, head) => {
    const authority = req.url ?? "";
    seen.push(authority);
    const [host, port] = authority.split(":");
    const upstream = connect(Number(port), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => {
      clientSocket.destroy();
    });
    clientSocket.on("error", () => {
      upstream.destroy();
    });
  });
  return proxy;
}

describe("useEnvProxyForFetch", () => {
  const originalEnv = { ...process.env };
  const originalDispatcher = getGlobalDispatcher();
  const servers: Server[] = [];

  beforeEach(() => {
    for (const name of PROXY_ENV) delete process.env[name];
  });

  afterEach(async () => {
    setGlobalDispatcher(originalDispatcher);
    process.env = { ...originalEnv };
    await Promise.all(servers.splice(0).map(close));
  });

  it("控えた fetch は共通設定が塞ぐ前の実装である", () => {
    expect(Function.prototype.toString.call(nativeFetch)).not.toContain("Real network access");
  });

  it("プロキシの環境変数が無ければ既定の接続先を変えない", () => {
    expect(useEnvProxyForFetch()).toBe(false);
    expect(getGlobalDispatcher()).toBe(originalDispatcher);
  });

  it("HTTP_PROXY が設定されていれば fetch がプロキシを通る", async () => {
    const target = createServer((_, res) => {
      res.end("from-target");
    });
    const seen: string[] = [];
    const proxy = createTunnelProxy(seen);
    servers.push(target, proxy);
    const targetUrl = await listen(target);
    process.env.HTTP_PROXY = await listen(proxy);

    expect(useEnvProxyForFetch()).toBe(true);
    const res = await nativeFetch(`${targetUrl}/rate_limit`);

    expect(await res.text()).toBe("from-target");
    expect(seen).toEqual([new URL(targetUrl).host]);
  });

  it("NO_PROXY に含まれる宛先へはプロキシを通さない", async () => {
    const target = createServer((_, res) => {
      res.end("from-target");
    });
    const seen: string[] = [];
    const proxy = createTunnelProxy(seen);
    servers.push(target, proxy);
    const targetUrl = await listen(target);
    process.env.HTTP_PROXY = await listen(proxy);
    process.env.NO_PROXY = "127.0.0.1";

    useEnvProxyForFetch();
    const res = await nativeFetch(`${targetUrl}/rate_limit`);

    expect(await res.text()).toBe("from-target");
    expect(seen).toEqual([]);
  });
});
