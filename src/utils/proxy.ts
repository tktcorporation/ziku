import { Effect } from "effect";
import type { Dispatcher } from "undici";
import { log } from "../ui/renderer";

/** undici の `EnvHttpProxyAgent` が読む、プロキシの接続先を指定する環境変数。 */
const PROXY_ENV_NAMES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"] as const;

/**
 * {@link useEnvProxyForFetch} の結果。
 *
 * - `NotConfigured`: プロキシの環境変数が無い。undici を読み込まず、接続は Node の既定のまま
 * - `Installed`: 既定の接続先をプロキシ経由のものへ差し替えた。`agent` は差し替えた接続先で、
 *   使い終わったテストが閉じるために返す
 * - `Invalid`: 環境変数の値をプロキシの URL として解釈できなかった。警告を 1 回出し、
 *   接続は Node の既定（直接接続）のまま
 */
export type FetchProxySetup =
  | { readonly _tag: "NotConfigured" }
  | { readonly _tag: "Installed"; readonly agent: Dispatcher }
  | {
      readonly _tag: "Invalid";
      /**
       * 直す必要のある環境変数の名前。値は認証情報を含みうるので持たない。
       * 個々の値が http(s) の URL として読めるかで絞り込み、絞り込めないときは値のある変数すべて。
       */
      readonly variables: readonly string[];
      readonly detail: string;
    };

/**
 * `fetch` が環境変数のプロキシ設定（`HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`）に従うようにする。
 *
 * Node の組み込み `fetch` は、`NODE_USE_ENV_PROXY=1` を付けて起動しない限りこれらの
 * 環境変数を読まず、宛先へ直接つなぐ。ziku の GitHub への通信（自前の `fetch`、Octokit、
 * giget によるテンプレートの tarball ダウンロード）はすべてこの `fetch` を通る。外向きの通信を
 * プロキシ経由に限る環境では、要求はプロキシに届かずに失敗する。GitHub の認証情報をプロキシが
 * 付ける環境では、プロキシを迂回した要求が未認証として扱われ、1 時間 60 回の上限に当たる。`NODE_USE_ENV_PROXY` は起動前に
 * 設定する必要があり、ziku の中からは有効にできないので、ここで既定の接続先を差し替える。
 *
 * プロキシの環境変数が 1 つも無いときは undici を読み込まない。undici は読み込んだ時点で
 * 自身の既定の接続先を Node の共有の接続先として登録するため、読み込むだけで接続の挙動が
 * 変わる。プロキシを使わない環境の接続は Node の既定のまま変わらない。
 *
 * 値をプロキシの URL として解釈できない（`127.0.0.1:3128` のようにスキームが無い等）ときは、
 * 警告を stderr に 1 回出し、直接接続のまま続ける。`--version` のようにネットワークを
 * 使わないコマンドまで止めないため。
 *
 * どの変数を使うかの判定は undici に任せる。undici は小文字の変数を大文字より優先し、
 * 小文字が空文字で設定されていてもそちらを採る（`https_proxy=""` と `HTTPS_PROXY=...` が
 * 両方あるとプロキシを使わない）。ここでの「いずれかが空でない値を持つか」の判定と undici の
 * 解決が食い違うのはこの組み合わせだけで、そのときは差し替えた接続先が直接つなぐ。
 *
 * CLI の起動時に、最初の通信より前に 1 回だけ実行する。失敗しない（解釈できない値は
 * `Invalid` として返す）。
 */
/**
 * プロキシの URL として読める値か。undici が受け付ける http: / https: のスキームを持つかを見る。
 * 警告で直すべき変数を名指しするためだけに使い、採否の判定は undici の constructor に任せる。
 */
function isProxyUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol } = new URL(value);
  return protocol === "http:" || protocol === "https:";
}

export function useEnvProxyForFetch(): Effect.Effect<FetchProxySetup> {
  const variables = PROXY_ENV_NAMES.filter((name) => (process.env[name] ?? "") !== "");
  if (variables.length === 0) return Effect.succeed({ _tag: "NotConfigured" });

  return Effect.gen(function* () {
    const { EnvHttpProxyAgent, setGlobalDispatcher } = yield* Effect.promise(
      () => import("undici"),
    );
    // 値の解釈は constructor の中で同期的に行われ、解釈できない URL は TypeError になる。
    const agent = yield* Effect.try({
      try: () => new EnvHttpProxyAgent(),
      catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
    });
    setGlobalDispatcher(agent);
    return { _tag: "Installed", agent } satisfies FetchProxySetup;
  }).pipe(
    Effect.catchAll((detail) =>
      Effect.sync((): FetchProxySetup => {
        const malformed = variables.filter((name) => !isProxyUrl(process.env[name] ?? ""));
        const named = malformed.length > 0 ? malformed : variables;
        log.warnToStderr(
          `Ignoring the proxy settings in ${named.join(", ")}: not a valid proxy URL (${detail}). ` +
            "ziku continues with a direct connection. Set the value as a full URL such as http://host:port.",
        );
        return { _tag: "Invalid", variables: named, detail };
      }),
    ),
  );
}
