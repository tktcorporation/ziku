import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

/** undici の `EnvHttpProxyAgent` が読む、プロキシの接続先を指定する環境変数。 */
const PROXY_ENV_NAMES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"] as const;

/**
 * `fetch` が環境変数のプロキシ設定（`HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`）に従うようにする。
 *
 * Node の組み込み `fetch` は、`NODE_USE_ENV_PROXY=1` を付けて起動しない限りこれらの
 * 環境変数を読まず、宛先へ直接つなぐ。ziku の GitHub API 呼び出し（自前の `fetch` と
 * Octokit）はすべてこの `fetch` を通るため、外向きの通信をプロキシ経由に限る環境では、
 * 要求がプロキシに届かずに失敗するか、プロキシを迂回して GitHub に未認証として扱われる。
 * `NODE_USE_ENV_PROXY` は起動前に設定する必要があり、ziku の中からは有効にできないので、
 * ここで既定の接続先を差し替える。
 *
 * プロキシの環境変数が 1 つも無いときは何もしない。プロキシを使わない環境の接続は
 * Node の既定のまま変わらない。
 *
 * CLI の起動時に、最初の通信より前に 1 回だけ呼ぶ。
 *
 * @returns 既定の接続先を差し替えたら true
 */
export function useEnvProxyForFetch(): boolean {
  const hasProxy = PROXY_ENV_NAMES.some((name) => (process.env[name] ?? "") !== "");
  if (!hasProxy) return false;

  setGlobalDispatcher(new EnvHttpProxyAgent());
  return true;
}
