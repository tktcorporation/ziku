import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "../../ui/renderer";
import { type FetchProxySetup, useEnvProxyForFetch } from "../proxy";

/**
 * undici が読み込まれた回数。
 *
 * undici は読み込んだ時点で Node の共有の接続先を自身の既定のものに置き換える。プロキシの
 * 環境変数が無いときに読み込まないことを確かめるため、読み込みを数える。このテストファイル
 * 自身は undici を読み込まない（下の `DISPATCHER_SYMBOLS` を直接読み書きする）。
 */
const undiciLoads = vi.hoisted(() => ({ count: 0 }));
vi.mock("undici", async (importOriginal) => {
  undiciLoads.count++;
  return importOriginal<typeof import("undici")>();
});

/**
 * Node の組み込み `fetch` と undici が共有する既定の接続先の置き場所。
 * Node の版によって参照する方が違うので、両方を控えて戻す。
 */
const DISPATCHER_SYMBOLS = [
  Symbol.for("undici.globalDispatcher.1"),
  Symbol.for("undici.globalDispatcher.2"),
] as const;

function currentDispatchers(): unknown[] {
  return DISPATCHER_SYMBOLS.map((symbol): unknown => Reflect.get(globalThis, symbol));
}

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
] as const;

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
    server.closeAllConnections();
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

function createTarget(body: string): Server {
  return createServer((_, res) => {
    res.end(body);
  });
}

describe("useEnvProxyForFetch", () => {
  const originalDispatchers = currentDispatchers();
  const servers: Server[] = [];
  const installed: FetchProxySetup[] = [];

  /** 結果を控えて返す。差し替えた接続先は afterEach で閉じる。 */
  async function setup(): Promise<FetchProxySetup> {
    const result = await Effect.runPromise(useEnvProxyForFetch());
    installed.push(result);
    return result;
  }

  beforeEach(() => {
    // 実行環境のプロキシ設定に左右されないよう、どの変数も無い状態から始める。
    for (const name of PROXY_ENV) vi.stubEnv(name, undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    DISPATCHER_SYMBOLS.forEach((symbol, i) => {
      Reflect.set(globalThis, symbol, originalDispatchers[i]);
    });
    await Promise.all(
      installed
        .splice(0)
        .map((result) => (result._tag === "Installed" ? result.agent.close() : Promise.resolve())),
    );
    await Promise.all(servers.splice(0).map(close));
  });

  it("控えた fetch は共通設定が塞ぐ前の実装である", () => {
    expect(Function.prototype.toString.call(nativeFetch)).not.toContain("Real network access");
  });

  // undici は一度読み込むと読み込み済みのまま残るので、プロキシを設定するテストより先に置く。
  it("プロキシの環境変数が無ければ undici を読み込まず、既定の接続先を変えない", async () => {
    expect(await setup()).toEqual({ _tag: "NotConfigured" });
    expect(undiciLoads.count).toBe(0);
    expect(currentDispatchers()).toEqual(originalDispatchers);
  });

  it("スキームの無い値は警告を 1 回出し、例外を投げず、既定の接続先を変えない", async () => {
    const warn = vi.spyOn(log, "warnToStderr").mockImplementation(() => {});
    vi.stubEnv("HTTPS_PROXY", "127.0.0.1:3128");

    const result = await setup();

    expect(result).toMatchObject({ _tag: "Invalid", variables: ["HTTPS_PROXY"] });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("HTTPS_PROXY");
    expect(warn.mock.calls[0][0]).toContain("direct connection");
    expect(currentDispatchers()).toEqual(originalDispatchers);
  });

  it("一部の変数だけが不正なら、警告はその変数だけを名指しする", async () => {
    const warn = vi.spyOn(log, "warnToStderr").mockImplementation(() => {});
    vi.stubEnv("HTTPS_PROXY", "127.0.0.1:3128");
    vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:3128");

    const result = await setup();

    expect(result).toMatchObject({ _tag: "Invalid", variables: ["HTTPS_PROXY"] });
    expect(warn.mock.calls[0][0]).toContain("in HTTPS_PROXY:");
  });

  it("HTTP_PROXY が設定されていれば fetch がプロキシを通る", async () => {
    const target = createTarget("from-target");
    const seen: string[] = [];
    const proxy = createTunnelProxy(seen);
    servers.push(target, proxy);
    const targetUrl = await listen(target);
    vi.stubEnv("HTTP_PROXY", await listen(proxy));

    expect((await setup())._tag).toBe("Installed");
    const res = await nativeFetch(`${targetUrl}/rate_limit`);

    expect(await res.text()).toBe("from-target");
    expect(seen).toEqual([new URL(targetUrl).host]);
  });

  it("NO_PROXY に含まれる宛先だけはプロキシを通さない", async () => {
    // 2 つの宛先は同じホストなので、NO_PROXY の `host:port` 形式でポートごとに分ける。
    const proxiedTarget = createTarget("proxied");
    const bypassedTarget = createTarget("bypassed");
    const seen: string[] = [];
    const proxy = createTunnelProxy(seen);
    servers.push(proxiedTarget, bypassedTarget, proxy);
    const proxiedUrl = await listen(proxiedTarget);
    const bypassedUrl = await listen(bypassedTarget);
    vi.stubEnv("HTTP_PROXY", await listen(proxy));
    vi.stubEnv("NO_PROXY", new URL(bypassedUrl).host);

    expect((await setup())._tag).toBe("Installed");
    const proxied = await nativeFetch(`${proxiedUrl}/rate_limit`);
    const bypassed = await nativeFetch(`${bypassedUrl}/rate_limit`);

    expect(await proxied.text()).toBe("proxied");
    expect(await bypassed.text()).toBe("bypassed");
    expect(seen).toEqual([new URL(proxiedUrl).host]);
  });
});
