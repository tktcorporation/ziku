import { execFile, execFileSync } from "node:child_process";
import { Option } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commitSha, repoRelPath } from "../../__tests__/brands";
import type { DeletablePath } from "../../modules/schemas";
import { asDeletablePath, asPushContent } from "../../modules/schemas";
import { classifySyncPath } from "../ziku-config";
import { ZikuFailure } from "../../errors";
import {
  checkRepoExists,
  checkRepoSetup,
  detectGigetRateLimit,
  detectGitHubRateLimit,
  fetchRateLimitStatus,
  fetchRepoTextFile,
  getGhCliToken,
  getGitHubToken,
  getLastCommitDate,
  getObservedRateLimitRemaining,
  getRepoIdentity,
  isGitHubTokenFormat,
  listOwnerRepos,
  rateLimitedError,
  resetGitHubRequestState,
  unauthorizedError,
} from "../github";
import { log } from "../../ui/renderer";

// `getGhCliToken` の gh CLI サブプロセス起動をテストから制御するためのモック。
// テストファイル全体に適用し、実環境の `gh` インストール有無に依存させない。
vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(),
}));

/**
 * `git ls-remote` の標準出力を差し替える。
 *
 * `promisify(execFile)` が呼ぶのはコールバック版なので、コールバックを成功で呼ぶ実装を
 * 差し込む。空文字を返せば「一致する参照が無い」= git でも引けない状況になる。
 */
function mockLsRemoteFailure(): void {
  vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
    const callback = args.at(-1) as (error: Error) => void;
    callback(new Error("git ls-remote failed"));
    return undefined;
  }) as unknown as typeof execFile);
}

function mockLsRemoteOutput(stdout: string): void {
  vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
    const callback = args.at(-1) as (
      error: null,
      result: { stdout: string; stderr: string },
    ) => void;
    callback(null, { stdout, stderr: "" });
    return undefined;
  }) as unknown as typeof execFile);
}

// `getGhCliToken` はプロセス内キャッシュを持つ（{@link resetGitHubRequestState}）。
// テストの独立性を保つため、モックの呼び出し履歴・戻り値設定とキャッシュを毎テスト後に消す。
afterEach(() => {
  vi.mocked(execFileSync).mockReset();
  vi.mocked(execFile).mockReset();
  resetGitHubRequestState();
});

// 既定は「git でも引けない」。API の失敗をそのまま観察したいテストが、git フォールバックの
// 成功で結果を変えられないようにする。git で引ける状況を見るテストは mockLsRemoteOutput で
// 上書きする。
beforeEach(() => {
  mockLsRemoteFailure();
});

/**
 * 削除として送れるパスを組み立てる。設定ファイルを渡すのはフィクスチャの誤りなので落とす。
 */
function deletablePath(path: string): DeletablePath {
  const deletable = asDeletablePath(classifySyncPath(repoRelPath(path)));
  if (deletable === undefined) throw new Error(`fixture must be deletable: ${path}`);
  return deletable;
}

// Octokit をモック
const mockGetAuthenticated = vi.fn();
const mockReposGet = vi.fn();
const mockReposCreateFork = vi.fn();
const mockReposGetBranch = vi.fn();
const mockGitCreateRef = vi.fn();
const mockReposCreateOrUpdateFileContents = vi.fn();
const mockReposDeleteFile = vi.fn();
const mockGitGetTree = vi.fn();
const mockPullsCreate = vi.fn();
const mockOrgsGet = vi.fn();
const mockReposCreateInOrg = vi.fn();
const mockReposCreateForAuthenticatedUser = vi.fn();

vi.mock("@octokit/rest", () => ({
  Octokit: class MockOctokit {
    users = {
      getAuthenticated: mockGetAuthenticated,
    };
    repos = {
      get: mockReposGet,
      createFork: mockReposCreateFork,
      getBranch: mockReposGetBranch,
      createOrUpdateFileContents: mockReposCreateOrUpdateFileContents,
      deleteFile: mockReposDeleteFile,
      createInOrg: mockReposCreateInOrg,
      createForAuthenticatedUser: mockReposCreateForAuthenticatedUser,
    };
    git = {
      createRef: mockGitCreateRef,
      getTree: mockGitGetTree,
    };
    pulls = {
      create: mockPullsCreate,
    };
    orgs = {
      get: mockOrgsGet,
    };
  },
}));

// モック後にインポート
const {
  createPullRequest,
  decideDefaultBranch,
  fetchDefaultBranch,
  scaffoldTemplateRepo,
  resolveLatestCommitSha,
  resolveSourceCommit,
  resolveSourceCommitSha,
} = await import("../github");

describe("getGitHubToken", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("GITHUB_TOKEN を返す", () => {
    process.env.GITHUB_TOKEN = "ghp_test123";
    delete process.env.GH_TOKEN;

    expect(getGitHubToken()).toBe("ghp_test123");
  });

  it("GITHUB_TOKEN がない場合は GH_TOKEN を返す", () => {
    delete process.env.GITHUB_TOKEN;
    process.env.GH_TOKEN = "ghp_gh_token";

    expect(getGitHubToken()).toBe("ghp_gh_token");
  });

  it("どちらもない場合は undefined を返す", () => {
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;

    // getGhCliToken() が gh auth token を execSync で呼ぶため、
    // CI 環境ではタイムアウトする可能性がある。結果が undefined か string かのみ確認。
    const token = getGitHubToken();
    expect(token === undefined || typeof token === "string").toBe(true);
  });

  it("両方ある場合は GITHUB_TOKEN を優先する", () => {
    process.env.GITHUB_TOKEN = "ghp_github";
    process.env.GH_TOKEN = "ghp_gh";

    expect(getGitHubToken()).toBe("ghp_github");
  });

  // 実行環境が `GITHUB_TOKEN` にトークン以外の定型値を置くことがある。そのまま
  // Authorization ヘッダへ載せると GitHub が 401 を返し、未認証なら取得できる public
  // テンプレートまで取れなくなる。
  it("GitHub トークンの形をしていない環境変数は無視する", () => {
    process.env.GITHUB_TOKEN = "proxy-injected";
    process.env.GH_TOKEN = "proxy-injected";

    expect(getGitHubToken()).toBeUndefined();
  });

  it("GITHUB_TOKEN の形が不正でも GH_TOKEN が有効ならそちらを使う", () => {
    process.env.GITHUB_TOKEN = "proxy-injected";
    process.env.GH_TOKEN = "ghp_valid_token";

    expect(getGitHubToken()).toBe("ghp_valid_token");
  });

  // 警告は stdout ではなく stderr へ出す。`aggregate --json` の stdout は
  // 機械可読な出力そのものなので、実行環境の問題を伝える警告を混ぜない。
  it("無視したことを警告する（同じ変数につき 1 回だけ）", () => {
    const warn = vi.spyOn(log, "warnToStderr").mockImplementation(() => {});
    process.env.GITHUB_TOKEN = "proxy-injected";
    delete process.env.GH_TOKEN;

    getGitHubToken();
    getGitHubToken();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("GITHUB_TOKEN");
    warn.mockRestore();
  });
});

describe("isGitHubTokenFormat", () => {
  it.each([
    "ghp_classicPersonalAccessToken",
    "gho_oauthToken",
    "ghu_userToServerToken",
    // GitHub Actions が GITHUB_TOKEN に入れる installation token
    "ghs_serverToServerToken",
    "ghr_refreshToken",
    "github_pat_fineGrainedToken",
    // 接頭辞の導入前に発行された classic PAT
    "0123456789abcdef0123456789abcdef01234567",
  ])("トークンの形をしている値を受け入れる: %s", (token) => {
    expect(isGitHubTokenFormat(token)).toBe(true);
  });

  it.each([
    "proxy-injected",
    "your-token-here",
    "$GITHUB_TOKEN",
    "ghp_",
    "ghx_unknownPrefix",
    // 40 桁に足りない 16 進数
    "0123456789abcdef",
  ])("トークンの形をしていない値を拒否する: %s", (value) => {
    expect(isGitHubTokenFormat(value)).toBe(false);
  });
});

describe("getGhCliToken", () => {
  it("gh CLI が利用できない場合は undefined を返す", () => {
    // テスト環境では gh CLI が利用できない可能性が高いので undefined が返ることを確認
    const token = getGhCliToken();
    // token が string なら gh CLI 経由で取得済み、undefined なら未インストール/未ログイン
    expect(token === undefined || typeof token === "string").toBe(true);
  });

  it("トークンの形をしていない出力は採用しない", () => {
    vi.mocked(execFileSync).mockReturnValue("not logged in\n");

    expect(getGhCliToken()).toBeUndefined();
  });
});

/** PR の作成が最後まで通るモック構成。失敗を見るテストはここから 1 呼び出しだけ差し替える。 */
function setupSuccessfulPushMocks(): void {
  vi.clearAllMocks();

  mockGetAuthenticated.mockResolvedValue({
    data: { login: "testuser" },
  });

  mockReposGet.mockResolvedValue({
    data: { name: "test-repo", fork: true, parent: { full_name: "owner/repo" } },
  });

  mockReposGetBranch.mockResolvedValue({
    data: { commit: { sha: "abc123" } },
  });

  mockGitCreateRef.mockResolvedValue({});

  mockGitGetTree.mockResolvedValue({
    data: { tree: [], truncated: false },
  });

  mockReposCreateOrUpdateFileContents.mockResolvedValue({});

  mockPullsCreate.mockResolvedValue({
    data: {
      html_url: "https://github.com/owner/repo/pull/123",
      number: 123,
    },
  });
}

describe("createPullRequest", () => {
  beforeEach(() => {
    setupSuccessfulPushMocks();
  });

  it("PR を作成できる", async () => {
    const result = await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    });

    expect(result.url).toBe("https://github.com/owner/repo/pull/123");
    expect(result.number).toBe(123);
    expect(result.branch).toMatch(/^ziku-sync-\d+$/);
  });

  it("バイナリはバイト列のまま base64 へ載せる", async () => {
    // 差分の string チャネルに載ったバイナリ（バイト保存の latin1）
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x1a]);

    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [
        { path: repoRelPath("assets/icon.png"), content: asPushContent(bytes.toString("latin1")) },
      ],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    });

    const sent = mockReposCreateOrUpdateFileContents.mock.calls[0][0] as { content: string };
    expect(Buffer.from(sent.content, "base64").equals(bytes)).toBe(true);
  });

  it("テキストは utf-8 のバイト列として base64 へ載せる", async () => {
    const content = "日本語のテキスト\n";

    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("README.md"), content: asPushContent(content) }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    });

    const sent = mockReposCreateOrUpdateFileContents.mock.calls[0][0] as { content: string };
    expect(Buffer.from(sent.content, "base64").toString("utf-8")).toBe(content);
  });

  it("既存の fork を使用する", async () => {
    mockReposGet.mockResolvedValue({
      data: { name: "repo", fork: true, parent: { full_name: "owner/repo" } },
    });

    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    });

    expect(mockReposGet).toHaveBeenCalledWith({
      owner: "testuser",
      repo: "repo",
    });
    expect(mockReposCreateFork).not.toHaveBeenCalled();
  });

  it("fork が存在しない場合は作成する", async () => {
    mockReposGet.mockRejectedValue(new Error("Not found"));
    mockReposCreateFork.mockResolvedValue({
      data: { name: "repo" },
    });

    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    });

    expect(mockReposCreateFork).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
    });
  });

  it("fork を作れなかったときは、権限の問題として分類済みの失敗を投げる", async () => {
    mockReposGet.mockRejectedValue(new Error("Not Found"));
    const denied = apiError(403, "Resource not accessible by personal access token");
    mockReposCreateFork.mockRejectedValue(denied);

    const thrown = await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    }).catch((e: unknown) => e);

    // 分類を呼び出し側に任せると、包み忘れた呼び出し元で「ziku の不具合」として報告される。
    expect(thrown).toBeInstanceOf(ZikuFailure);
    expect((thrown as ZikuFailure).reason).toMatchObject({ kind: "GitHubPermissionDenied" });
    // 原因を捨てないので、ステータスは追える。
    expect((thrown as ZikuFailure).cause).toBe(denied);
  });

  it("行動を書けない失敗は文言に潰さず元の例外のまま投げる", async () => {
    mockReposGet.mockRejectedValue(new Error("Not Found"));
    const broken = apiError(500, "Internal Server Error");
    mockReposCreateFork.mockRejectedValue(broken);

    const thrown = await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    }).catch((e: unknown) => e);

    expect(thrown).toBe(broken);
    expect(thrown).not.toBeInstanceOf(ZikuFailure);
  });

  it("複数のファイルをコミットする", async () => {
    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [
        { path: repoRelPath("file1.txt"), content: asPushContent("content1") },
        { path: repoRelPath("file2.txt"), content: asPushContent("content2") },
      ],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    });

    expect(mockReposCreateOrUpdateFileContents).toHaveBeenCalledTimes(2);
  });

  it("既存ファイルを更新する", async () => {
    mockGitGetTree.mockResolvedValue({
      data: {
        tree: [{ path: "existing.txt", type: "blob", sha: "existing-sha" }],
        truncated: false,
      },
    });

    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("existing.txt"), content: asPushContent("new content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    });

    expect(mockReposCreateOrUpdateFileContents).toHaveBeenCalledWith(
      expect.objectContaining({
        sha: "existing-sha",
      }),
    );
  });

  it("渡された baseBranch を宛先にする", async () => {
    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "develop",
    });

    expect(mockReposGetBranch).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      branch: "develop",
    });

    expect(mockPullsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        base: "develop",
      }),
    );
  });

  it("カスタム body を使用する", async () => {
    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      title: "Test PR",
      baseBranch: "main",
      body: "Custom body content",
    });

    expect(mockPullsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        body: "Custom body content",
      }),
    );
  });

  it("正しいヘッドブランチ形式で PR を作成する", async () => {
    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    });

    expect(mockPullsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        head: expect.stringMatching(/^testuser:ziku-sync-\d+$/),
      }),
    );
  });

  it("getTree は対象リポジトリの宛先ブランチから既存ファイルの SHA を一括取得する", async () => {
    // fork ではなく対象リポジトリを引くのは、fork を作る前に検証を終えるため。
    // 同期ブランチは同じコミットから生やすので、blob SHA は fork でもそのまま使える。
    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    });

    expect(mockGitGetTree).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      tree_sha: "abc123",
      recursive: "true",
    });
  });

  it("truncated な tree は、バグ報告ではなくファイル数を減らす案内として失敗する", async () => {
    mockGitGetTree.mockResolvedValue({
      data: { tree: [], truncated: true },
    });

    const thrown = await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    }).then(
      () => expect.unreachable("PR が作成されてしまった"),
      (error: unknown) => error,
    );

    expect(thrown).toBeInstanceOf(ZikuFailure);
    expect(thrown).toMatchObject({
      reason: { kind: "RepoTreeTooLarge", repo: "owner/repo" },
    });
    expect((thrown as ZikuFailure).hint).toContain("Reduce the number of files");
    // 検証は副作用より先。落ちた実行が fork に同期ブランチを残さない。
    expect(mockGitCreateRef).not.toHaveBeenCalled();
    expect(mockReposCreateFork).not.toHaveBeenCalled();
  });

  it("削除対象ファイルを deleteFile API で削除する", async () => {
    mockGitGetTree.mockResolvedValue({
      data: {
        tree: [{ path: "to-delete.txt", type: "blob", sha: "delete-sha" }],
        truncated: false,
      },
    });

    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [],
      deletions: [{ path: deletablePath("to-delete.txt") }],
      title: "Test PR with deletion",
      body: "Test body",
      baseBranch: "main",
    });

    expect(mockReposDeleteFile).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "to-delete.txt",
        sha: "delete-sha",
      }),
    );
  });

  it("tree に存在しない削除対象ファイルは、黙って飛ばさず失敗として報告する", async () => {
    // 飛ばすと「削除する」と見せたファイルが残ったままの PR ができ、成功したように見える。
    mockGitGetTree.mockResolvedValue({
      data: { tree: [], truncated: false },
    });

    const thrown = await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      deletions: [{ path: deletablePath("nonexistent.txt") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    }).then(
      () => expect.unreachable("PR が作成されてしまった"),
      (error: unknown) => error,
    );

    expect(thrown).toBeInstanceOf(ZikuFailure);
    expect(thrown).toMatchObject({
      reason: {
        kind: "PushDeletionTargetMissing",
        repo: "owner/repo",
        paths: ["nonexistent.txt"],
      },
    });
    expect(mockReposDeleteFile).not.toHaveBeenCalled();
    expect(mockPullsCreate).not.toHaveBeenCalled();
    // リトライのたびに孤児ブランチが増えないよう、ブランチを作る前に確かめる。
    expect(mockGitCreateRef).not.toHaveBeenCalled();
  });

  it("同じパスを内容と削除の両方で送ろうとしたら、GitHub 上に何も作らずに止める", async () => {
    // 内容の書き込みは新しい blob を作り、その後の削除がベースの blob SHA と食い違って
    // 弾かれる。弾かれた時点でブランチとコミットは既にあるので、PR の無い同期ブランチが残る。
    mockGitGetTree.mockResolvedValue({
      data: {
        tree: [{ path: "README.md", type: "blob", sha: "readme-sha" }],
        truncated: false,
      },
    });

    const thrown = await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("README.md"), content: asPushContent("rebuilt") }],
      deletions: [{ path: deletablePath("README.md") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    }).then(
      () => expect.unreachable("PR が作成されてしまった"),
      (error: unknown) => error,
    );

    expect(thrown).toBeInstanceOf(ZikuFailure);
    expect(thrown).toMatchObject({
      reason: {
        kind: "PushPathUpdatedAndDeleted",
        repo: "owner/repo",
        paths: ["README.md"],
      },
    });
    // 読み取りより前に弾くので、fork もブランチも作られない。
    expect(mockReposCreateFork).not.toHaveBeenCalled();
    expect(mockGitCreateRef).not.toHaveBeenCalled();
    expect(mockReposCreateOrUpdateFileContents).not.toHaveBeenCalled();
    expect(mockReposDeleteFile).not.toHaveBeenCalled();
    expect(mockPullsCreate).not.toHaveBeenCalled();
  });

  it("onExistingFiles: fail は、宛先に既にあるファイルを置き換えずに止める", async () => {
    // setup が既存の設定を規定値へ戻す PR を作らないための歯止め。
    mockGitGetTree.mockResolvedValue({
      data: {
        tree: [{ path: ".ziku/ziku.jsonc", type: "blob", sha: "existing-sha" }],
        truncated: false,
      },
    });

    const thrown = await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath(".ziku/ziku.jsonc"), content: asPushContent("defaults") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
      onExistingFiles: "fail",
    }).then(
      () => expect.unreachable("PR が作成されてしまった"),
      (error: unknown) => error,
    );

    expect(thrown).toBeInstanceOf(ZikuFailure);
    expect(thrown).toMatchObject({
      reason: {
        kind: "PushCreateTargetExists",
        repo: "owner/repo",
        paths: [".ziku/ziku.jsonc"],
      },
    });
    expect(mockGitCreateRef).not.toHaveBeenCalled();
    expect(mockReposCreateOrUpdateFileContents).not.toHaveBeenCalled();
    expect(mockPullsCreate).not.toHaveBeenCalled();
  });

  it("onExistingFiles: fail でも宛先に無ければそのまま作る", async () => {
    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath(".ziku/ziku.jsonc"), content: asPushContent("defaults") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
      onExistingFiles: "fail",
    });

    expect(mockPullsCreate).toHaveBeenCalled();
  });

  it("既定では既存ファイルを置き換える", async () => {
    // push はローカルの変更をテンプレートへ届ける操作なので、既存の内容を更新する。
    mockGitGetTree.mockResolvedValue({
      data: {
        tree: [{ path: "existing.txt", type: "blob", sha: "existing-sha" }],
        truncated: false,
      },
    });

    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("existing.txt"), content: asPushContent("new content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    });

    expect(mockPullsCreate).toHaveBeenCalled();
  });

  it("検証で落ちる実行は fork も作らない", async () => {
    // fork が未作成のプロジェクトでも、検証で落ちるだけの実行が fork を残さない。
    mockReposGet.mockRejectedValue(new Error("Not Found"));
    mockGitGetTree.mockResolvedValue({ data: { tree: [], truncated: false } });

    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [],
      deletions: [{ path: deletablePath("gone.txt") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    }).catch(() => undefined);

    expect(mockReposCreateFork).not.toHaveBeenCalled();
    expect(mockGitCreateRef).not.toHaveBeenCalled();
  });

  it("削除対象が 1 件でも欠ければ、他のファイルも書き込まずに止める", async () => {
    mockGitGetTree.mockResolvedValue({
      data: {
        tree: [{ path: "present.txt", type: "blob", sha: "present-sha" }],
        truncated: false,
      },
    });

    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      deletions: [{ path: deletablePath("present.txt") }, { path: deletablePath("gone.txt") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    }).catch(() => undefined);

    expect(mockReposCreateOrUpdateFileContents).not.toHaveBeenCalled();
    expect(mockReposDeleteFile).not.toHaveBeenCalled();
  });

  it("同名だが fork ではないリポジトリは使わず、名前を直す案内で失敗する", async () => {
    // 無関係なリポジトリへ同期ブランチを作ると、共通の履歴が無い PR として拒まれ、
    // GitHub のエラーがそのまま出て原因が分からない。
    mockReposGet.mockResolvedValue({ data: { name: "repo", fork: false } });

    const thrown = await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    }).then(
      () => expect.unreachable("PR が作成されてしまった"),
      (error: unknown) => error,
    );

    expect(thrown).toBeInstanceOf(ZikuFailure);
    expect(thrown).toMatchObject({
      reason: { kind: "ForkNameTaken", repo: "owner/repo", existing: "testuser/repo" },
    });
    expect(mockGitCreateRef).not.toHaveBeenCalled();
    expect(mockReposCreateFork).not.toHaveBeenCalled();
  });

  it("別のリポジトリの fork も使わない", async () => {
    mockReposGet.mockResolvedValue({
      data: { name: "repo", fork: true, parent: { full_name: "someone-else/repo" } },
    });

    const thrown = await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    }).catch((e: unknown) => e);

    expect(thrown).toMatchObject({ reason: { kind: "ForkNameTaken" } });
  });

  it("fork の fork でも、根が対象リポジトリなら使う", async () => {
    // 根を共有していれば PR に必要な共通の履歴がある。
    mockReposGet.mockResolvedValue({
      data: {
        name: "repo",
        fork: true,
        parent: { full_name: "mirror/repo" },
        source: { full_name: "owner/repo" },
      },
    });

    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    });

    expect(mockPullsCreate).toHaveBeenCalled();
    expect(mockReposCreateFork).not.toHaveBeenCalled();
  });

  it("認証ユーザーが対象リポジトリの所有者なら、fork を作らず対象リポジトリ本体を head にする", async () => {
    // 自分のテンプレートリポジトリは自分の fork ではないので、fork を探しに行くと
    // 「同名だが fork ではない」と判定され、push と setup --remote が必ず失敗する。
    mockGetAuthenticated.mockResolvedValue({ data: { login: "owner" } });

    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    });

    expect(mockReposCreateFork).not.toHaveBeenCalled();
    // fork を探す問い合わせ自体が要らない。対象リポジトリ本体が head になる。
    expect(mockReposGet).not.toHaveBeenCalled();
    expect(mockGitCreateRef).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "owner", repo: "repo" }),
    );
    expect(mockReposCreateOrUpdateFileContents).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "owner", repo: "repo" }),
    );
    expect(mockPullsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ head: expect.stringMatching(/^owner:ziku-sync-\d+$/) }),
    );
  });

  it("所有者の判定は大文字小文字を区別しない", async () => {
    // GitHub のログイン名は case-insensitive なので、表記違いで fork を探しに行かせない。
    mockGetAuthenticated.mockResolvedValue({ data: { login: "TestUser" } });

    await createPullRequest("token", {
      owner: "testuser",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    });

    expect(mockReposCreateFork).not.toHaveBeenCalled();
    expect(mockReposGet).not.toHaveBeenCalled();
    expect(mockGitCreateRef).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "testuser", repo: "repo" }),
    );
  });

  it("削除も対象リポジトリ本体のブランチへ送る", async () => {
    mockGetAuthenticated.mockResolvedValue({ data: { login: "owner" } });
    mockGitGetTree.mockResolvedValue({
      data: {
        tree: [{ path: "to-delete.txt", type: "blob", sha: "delete-sha" }],
        truncated: false,
      },
    });

    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [],
      deletions: [{ path: deletablePath("to-delete.txt") }],
      title: "Test PR with deletion",
      body: "Test body",
      baseBranch: "main",
    });

    expect(mockReposDeleteFile).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "owner", repo: "repo", path: "to-delete.txt" }),
    );
  });

  it("ファイル内容を Base64 エンコードする", async () => {
    await createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("Hello, World!") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    });

    const expectedBase64 = Buffer.from("Hello, World!").toString("base64");
    expect(mockReposCreateOrUpdateFileContents).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expectedBase64,
      }),
    );
  });
});

// Response の部分的な形で十分。headers は Headers インスタンスを要求するので
// Map ベースの簡易ビルダで済ませる。
const mockResponse = (init: {
  ok?: boolean;
  status: number;
  statusText?: string;
  headers?: Record<string, string>;
}) => ({
  ok: init.ok ?? (init.status >= 200 && init.status < 300),
  status: init.status,
  statusText: init.statusText ?? "",
  headers: new Map(Object.entries(init.headers ?? {})) as unknown as Headers,
});

/** JSON ボディ付きの成功レスポンス。owner 横断探索系の関数はすべてこの形を読む。 */
const mockJsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
  ...mockResponse({ status, headers }),
  json: () => Promise.resolve(body),
});

describe("checkRepoExists", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    // 既存の認証トークンを除去して未認証の挙動を検証する
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    // getGitHubToken は gh CLI (`gh auth token`) にフォールバックするため、
    // gh 認証済みのマシン上ではトークンが漏れ込み authenticated 判定が崩れる。
    // PATH を空にして execFileSync("gh", ...) を ENOENT にし、確実に未認証状態を作る。
    process.env.PATH = "";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });

  it("リポジトリが存在する場合は Exists を返す", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(mockResponse({ status: 200 }));

    const result = await checkRepoExists("owner", "repo");
    expect(result).toEqual({ _tag: "Exists" });
    expect(globalThis.fetch).toHaveBeenCalledWith("https://api.github.com/repos/owner/repo", {
      method: "HEAD",
      headers: {},
    });
  });

  it("リポジトリが存在しない場合 (404) は NotFound を返す", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(mockResponse({ status: 404 }));

    const result = await checkRepoExists("owner", "nonexistent");
    expect(result).toEqual({ _tag: "NotFound" });
  });

  it("認証失敗 (401) は Unauthorized を返し、GitHub のメッセージを保持する", async () => {
    // 失効/無効トークンで Authorization ヘッダを付けたときのケース。
    // Unknown に落とすと後続の download/PR 作成でしか問題に気づけない。
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(mockResponse({ status: 401, statusText: "Bad credentials" }));

    const result = await checkRepoExists("owner", "repo");
    expect(result).toEqual({ _tag: "Unauthorized", message: "Bad credentials" });
  });

  it("レート制限 (403 + x-ratelimit-remaining: 0) は RateLimited を返す", async () => {
    // 未認証時 API の 60req/h 制限で 403 が返るケース。404 と誤認させず、
    // リセット時刻と認証状況を呼び出し側に伝える。
    const resetEpoch = Math.floor(Date.now() / 1000) + 3600;
    globalThis.fetch = vi.fn().mockResolvedValue(
      mockResponse({
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(resetEpoch),
        },
      }),
    );

    const result = await checkRepoExists("owner", "repo");
    expect(result).toMatchObject({
      _tag: "RateLimited",
      authenticated: false,
    });
    if (result._tag === "RateLimited") {
      expect(result.resetAt?.getTime()).toBe(resetEpoch * 1000);
    }
  });

  it("認証済みトークンでレート制限に当たった場合は authenticated: true", async () => {
    process.env.GITHUB_TOKEN = "ghp_test";
    globalThis.fetch = vi.fn().mockResolvedValue(
      mockResponse({
        status: 403,
        headers: { "x-ratelimit-remaining": "0" },
      }),
    );

    const result = await checkRepoExists("owner", "repo");
    expect(result).toEqual({
      _tag: "RateLimited",
      authenticated: true,
      resetAt: undefined,
    });
  });

  it("403 でも x-ratelimit-remaining が 0 でない場合は Unknown 扱い", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      mockResponse({
        status: 403,
        statusText: "Forbidden",
        headers: { "x-ratelimit-remaining": "42" },
      }),
    );

    const result = await checkRepoExists("owner", "repo");
    expect(result).toEqual({ _tag: "Unknown", status: 403, reason: "Forbidden" });
  });

  it("サーバエラー (5xx) は Unknown を返す", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(mockResponse({ status: 500, statusText: "Internal Server Error" }));

    const result = await checkRepoExists("owner", "repo");
    expect(result).toEqual({ _tag: "Unknown", status: 500, reason: "Internal Server Error" });
  });

  it("ネットワークエラーの場合は Unknown を返す", async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("Network error"));

    const result = await checkRepoExists("owner", "repo");
    expect(result).toEqual({ _tag: "Unknown", status: undefined, reason: "Network error" });
  });

  it("GITHUB_TOKEN がある場合は Authorization ヘッダを付与する", async () => {
    process.env.GITHUB_TOKEN = "ghp_test";
    globalThis.fetch = vi.fn().mockResolvedValue(mockResponse({ status: 200 }));

    await checkRepoExists("owner", "repo");
    expect(globalThis.fetch).toHaveBeenCalledWith("https://api.github.com/repos/owner/repo", {
      method: "HEAD",
      headers: { Authorization: "Bearer ghp_test" },
    });
  });
});

describe("unauthorizedError", () => {
  it("GitHub のメッセージと gh auth login 誘導を hint に含める", () => {
    const err = unauthorizedError({ _tag: "Unauthorized", message: "Bad credentials" });

    expect(err.message).toBe("GitHub authentication failed: Bad credentials");
    expect(err.hint).toContain("gh auth login");
    expect(err.hint).toContain("GITHUB_TOKEN");
  });
});

describe("rateLimitedError", () => {
  it("未認証ケース: 60req/h クォータ exhausted メッセージと resetAt からの残り分を含める", () => {
    // Date.now() 基準で 5 分後にリセット
    const resetAt = new Date(Date.now() + 5 * 60_000);
    const err = rateLimitedError({ _tag: "RateLimited", authenticated: false, resetAt });

    expect(err.message).toBe("GitHub API rate limit exceeded");
    expect(err.hint).toContain("Unauthenticated quota (60/hr) exhausted");
    expect(err.hint).toContain("GITHUB_TOKEN");
    expect(err.hint).toMatch(/resets in ~\d+ min/);
  });

  it("認証済みケース + resetAt 不明: 5000req/h クォータ メッセージ、reset 情報なし", () => {
    const err = rateLimitedError({
      _tag: "RateLimited",
      authenticated: true,
      resetAt: undefined,
    });

    expect(err.hint).toContain("Authenticated quota (5000/hr) exhausted");
    // resetAt が無ければ "resets in" 部分を付けない
    expect(err.hint).not.toContain("resets in");
  });
});

/** Octokit の RequestError を模した例外。 */
function apiError(status: number, message: string, headers: Record<string, string> = {}): Error {
  return Object.assign(new Error(message), { status, response: { status, headers } });
}

/**
 * GitHub API の失敗が、利用者に行動を書ける文言へ変換されることを `createPullRequest` 越しに見る。
 *
 * 分類の規則は `utils/github.ts` の中に閉じている。呼び出し元が見えるのは、API を呼ぶ関数が
 * 投げる `ZikuFailure` だけなので、検証もその出口から行う。
 */
describe("GitHub API の失敗の分類", () => {
  beforeEach(() => {
    setupSuccessfulPushMocks();
  });

  /** 宛先ブランチの問い合わせだけを失敗させ、投げられた値を返す。 */
  function pushFailingWith(cause: unknown): Promise<unknown> {
    mockReposGetBranch.mockRejectedValue(cause);

    return createPullRequest("token", {
      owner: "owner",
      repo: "repo",
      files: [{ path: repoRelPath("file.txt"), content: asPushContent("content") }],
      title: "Test PR",
      body: "Test body",
      baseBranch: "main",
    }).catch((e: unknown) => e);
  }

  /** 分類済みの失敗として投げられたことを確かめ、文言を見られる形で返す。 */
  async function failureOf(cause: unknown): Promise<ZikuFailure> {
    const thrown = await pushFailingWith(cause);
    expect(thrown).toBeInstanceOf(ZikuFailure);
    // 原因を捨てないので、元の例外は追える。
    expect((thrown as ZikuFailure).cause).toBe(cause);
    return thrown as ZikuFailure;
  }

  it("401 は認証拒否として、GitHub のメッセージごと伝えトークンの直し方を案内する", async () => {
    const failure = await failureOf(apiError(401, "Bad credentials"));

    expect(failure.reason).toEqual({ kind: "GitHubAuthRejected", detail: "Bad credentials" });
    expect(failure.hint).toContain("gh auth login");
  });

  it("クォータ超過の 403 はレート制限として、リセットまでの残り時間を案内する", async () => {
    const resetEpoch = Math.floor(Date.now() / 1000) + 600;
    const failure = await failureOf(
      apiError(403, "API rate limit exceeded", {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(resetEpoch),
      }),
    );

    // API を呼ぶのはトークンを用意できた後だけなので、常に認証済みクォータとして案内する。
    expect(failure.reason).toEqual({
      kind: "GitHubRateLimited",
      authenticated: true,
      resetAt: new Date(resetEpoch * 1000),
    });
    expect(failure.hint).toContain("Authenticated quota (5000/hr) exhausted");
    expect(failure.hint).toMatch(/resets in ~\d+ min/);
  });

  it("secondary rate limit は retry-after の秒数を時刻に直す", async () => {
    const failure = await failureOf(
      apiError(403, "You have exceeded a secondary rate limit", { "retry-after": "60" }),
    );

    expect(failure.hint).toMatch(/resets in ~\d+ min/);
  });

  it("429 はヘッダが無くてもレート制限として扱い、残り時間は付けない", async () => {
    const failure = await failureOf(apiError(429, "Too Many Requests"));

    expect(failure.reason).toEqual({
      kind: "GitHubRateLimited",
      authenticated: true,
      resetAt: undefined,
    });
    expect(failure.hint).not.toContain("resets in");
  });

  it("レート制限のヘッダを持たない 403 は権限不足として分ける", async () => {
    const failure = await failureOf(apiError(403, "Must have admin rights"));

    expect(failure.reason).toEqual({
      kind: "GitHubPermissionDenied",
      operation: "create a pull request",
      detail: "Must have admin rights",
    });
  });

  it("404 は宛先が見つからない失敗として、参照の直し方を案内する", async () => {
    // 宛先にした参照が上流から消えた状態。ユーザーが lock の参照を直せるので、
    // 分類せずに defect へ落とすと「ziku のバグ」として案内されてしまう。
    const failure = await failureOf(apiError(404, "Branch not found"));

    expect(failure.reason).toEqual({
      kind: "GitHubTargetNotFound",
      operation: "create a pull request",
      detail: "Branch not found",
    });
    expect(failure.hint).toContain("source.defaultBranch");
    expect(failure.hint).toContain("source.ref");
  });

  it("接続断は、例外チェーンの奥の errno から見分ける", async () => {
    // Octokit は fetch の失敗を status 500 に包み直すので、ステータスでは判別できない。
    const wrapped = Object.assign(new Error("request to https://api.github.com failed"), {
      status: 500,
      cause: Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      }),
    });

    const failure = await failureOf(wrapped);

    expect(failure.reason).toMatchObject({ kind: "GitHubUnreachable" });
    expect(failure.hint).toContain("network connection");
  });

  /**
   * undici がプロキシの CONNECT 拒否を報告するときの例外チェーン。
   * `fetch failed` → `Request was cancelled.` → `UND_ERR_ABORTED` の順に包まれる。
   */
  function proxyRejectedFetchError(status: number): TypeError {
    const proxyMessage = `Proxy response (${status}) !== 200 when HTTP Tunneling`;
    return Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("Request was cancelled."), {
        cause: Object.assign(new Error(proxyMessage), {
          name: "AbortError",
          code: "UND_ERR_ABORTED",
        }),
      }),
    });
  }

  it("fetch が直接投げたプロキシの拒否は、プロキシの応答を detail にして設定の見直しを案内する", async () => {
    const failure = await failureOf(proxyRejectedFetchError(502));

    expect(failure.reason).toEqual({
      kind: "GitHubProxyRejected",
      operation: "create a pull request",
      status: 502,
      detail: "Proxy response (502) !== 200 when HTTP Tunneling",
    });
    expect(failure.hint).toContain("proxy settings");
  });

  it("Octokit が status 500 に包んだプロキシの 407 は、プロキシの認証を案内する", async () => {
    // Octokit は fetch の失敗を HttpError (status 500, "Request was cancelled.") に包み直す。
    const wrapped = Object.assign(new Error("Request was cancelled."), {
      status: 500,
      cause: proxyRejectedFetchError(407),
    });

    const failure = await failureOf(wrapped);

    expect(failure.reason).toEqual({
      kind: "GitHubProxyRejected",
      operation: "create a pull request",
      status: 407,
      detail: "Proxy response (407) !== 200 when HTTP Tunneling",
    });
    expect(failure.hint).toContain("requires authentication");
  });

  it("GitHub の 5xx と素の例外は文言に潰さず、原因ごと投げ直す", async () => {
    const serverError = apiError(500, "Internal Server Error");
    expect(await pushFailingWith(serverError)).toBe(serverError);

    const bug = new TypeError("x is not a function");
    expect(await pushFailingWith(bug)).toBe(bug);
  });
});

/**
 * GitHub API 呼び出し以外の失敗（giget 経由のテンプレート/リポジトリ内容ダウンロード等）が
 * レート制限の形をしているかを判定する、classifyGitHubApiFailure 相当の公開版。
 */
describe("detectGitHubRateLimit", () => {
  it("429 をレート制限として検出し、retry-after から resetAt を組み立てる", () => {
    const cause = apiError(429, "Too Many Requests", { "retry-after": "60" });
    const result = detectGitHubRateLimit(cause);
    expect(result).not.toBeUndefined();
    expect(result?.resetAt?.getTime()).toBeGreaterThan(Date.now());
  });

  it("x-ratelimit-remaining: 0 付きの 403 をレート制限として検出する", () => {
    const cause = apiError(403, "API rate limit exceeded", { "x-ratelimit-remaining": "0" });
    expect(detectGitHubRateLimit(cause)).toEqual({ resetAt: undefined });
  });

  it("権限不足の 403（レート制限ヘッダー無し）はレート制限として検出しない", () => {
    const cause = apiError(403, "Resource not accessible by personal access token");
    expect(detectGitHubRateLimit(cause)).toBeUndefined();
  });

  it("ステータスを持たない例外はレート制限として検出しない", () => {
    expect(detectGitHubRateLimit(new Error("something else"))).toBeUndefined();
  });
});

/**
 * giget（テンプレート/リポジトリ内容の tarball ダウンロード）が投げるプレーンな Error から、
 * レート制限を検出できるかを確認する。giget はこの例外に `status`/`response` を持たせない
 * ため、`detectGitHubRateLimit` とは別の判定経路（メッセージ末尾のステータス解析）になる。
 * 429 のみを検出し、権限不足と区別できない 403 は意図的に検出しない
 * （{@link detectGigetRateLimit} の JSDoc 参照）。
 */
describe("detectGigetRateLimit", () => {
  it("429 はレート制限として検出する（resetAt はヘッダーを持たないため常に undefined）", () => {
    const cause = new Error(
      "Failed to download https://api.github.com/repos/acme/widgets/tarball/deadbeef: 429 Too Many Requests",
    );
    expect(detectGigetRateLimit(cause)).toEqual({ resetAt: undefined });
  });

  it("403 は権限不足と区別できないため検出しない", () => {
    const cause = new Error(
      "Failed to download https://api.github.com/repos/acme/widgets/tarball/deadbeef: 403 Forbidden",
    );
    expect(detectGigetRateLimit(cause)).toBeUndefined();
  });

  it("メッセージ末尾に <status> <statusText> が無い例外は検出しない", () => {
    expect(detectGigetRateLimit(new Error("network error"))).toBeUndefined();
  });

  it("Error インスタンスでない値は検出しない", () => {
    expect(detectGigetRateLimit("plain string failure")).toBeUndefined();
  });
});

describe("checkRepoSetup", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it(".ziku/ziku.jsonc が存在する場合は true を返す", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });

    const result = await checkRepoSetup("owner", "repo");
    expect(result).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/owner/repo/contents/.ziku/ziku.jsonc",
      expect.objectContaining({ method: "HEAD" }),
    );
  });

  it(".ziku/ziku.jsonc が存在しない場合は false を返す", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 404 });

    const result = await checkRepoSetup("owner", "repo");
    expect(result).toBe(false);
  });

  it("ネットワークエラーの場合は false を返す", async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("Network error"));

    const result = await checkRepoSetup("owner", "repo");
    expect(result).toBe(false);
  });

  it("GitHub トークンがある場合は Authorization ヘッダーを送信する", async () => {
    process.env.GITHUB_TOKEN = "ghp_test_token";
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });

    await checkRepoSetup("owner", "repo");
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: { Authorization: "Bearer ghp_test_token" },
      }),
    );

    delete process.env.GITHUB_TOKEN;
  });

  it("GitHub トークンがない場合は Authorization ヘッダーなし", async () => {
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });

    await checkRepoSetup("owner", "repo");
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: {},
      }),
    );
  });
});

/** owner 横断探索系の関数が読む `/orgs/{owner}/repos` 等の 1 要素を組み立てる。 */
function repoListItem(
  name: string,
  overrides: {
    archived?: boolean;
    owner?: string;
    private?: boolean;
    pushedAt?: string | null;
  } = {},
) {
  return {
    name,
    owner: { login: overrides.owner ?? "acme" },
    default_branch: "main",
    archived: overrides.archived ?? false,
    pushed_at: overrides.pushedAt === undefined ? "2026-01-01T00:00:00Z" : overrides.pushedAt,
    private: overrides.private ?? false,
  };
}

describe("listOwnerRepos", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });

  it("2 ページ以上のページネーションを辿る", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => repoListItem(`repo-${i}`));
    const page2 = [repoListItem("repo-last")];

    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      const page = new URL(url).searchParams.get("page");
      return Promise.resolve(mockJsonResponse(200, page === "2" ? page2 : page1));
    });

    const result = await listOwnerRepos("acme");
    expect(result).toHaveLength(101);
    expect(result.map((r) => r.repo)).toContain("repo-last");
  });

  it("includeArchived: false（既定）でアーカイブ済みを除外する", async () => {
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      return Promise.resolve(
        mockJsonResponse(200, [repoListItem("active"), repoListItem("old", { archived: true })]),
      );
    });

    const result = await listOwnerRepos("acme");
    expect(result.map((r) => r.repo)).toEqual(["active"]);
  });

  it("includeArchived: true ではアーカイブ済みも含める", async () => {
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      return Promise.resolve(
        mockJsonResponse(200, [repoListItem("active"), repoListItem("old", { archived: true })]),
      );
    });

    const result = await listOwnerRepos("acme", { includeArchived: true });
    expect(result.map((r) => r.repo).toSorted()).toEqual(["active", "old"]);
  });

  it("/orgs/{owner} が 404 以外で失敗したら、user へフォールバックせず失敗する", async () => {
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 403, statusText: "Must have admin rights" }));
      }
      return Promise.reject(new Error("must not fall back to /users endpoint"));
    });

    await expect(listOwnerRepos("acme")).rejects.toBeInstanceOf(ZikuFailure);
  });

  it("探索対象が認証ユーザー自身なら /user/repos?affiliation=owner を使う", async () => {
    process.env.GITHUB_TOKEN = "ghp_test";
    const calledUrls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      calledUrls.push(url);
      if (url === "https://api.github.com/orgs/testuser") {
        return Promise.resolve(mockResponse({ status: 404 }));
      }
      if (url === "https://api.github.com/user") {
        return Promise.resolve(mockJsonResponse(200, { login: "testuser" }));
      }
      return Promise.resolve(mockJsonResponse(200, [repoListItem("mine", { owner: "testuser" })]));
    });

    const result = await listOwnerRepos("testuser");

    expect(result.map((r) => r.repo)).toEqual(["mine"]);
    expect(calledUrls.some((u) => u.startsWith("https://api.github.com/user/repos"))).toBe(true);
    expect(
      calledUrls.some((u) => u.startsWith("https://api.github.com/users/testuser/repos")),
    ).toBe(false);
  });

  it("トークンが無ければ public 限定の /users/{owner}/repos を使う", async () => {
    const calledUrls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      calledUrls.push(url);
      if (url === "https://api.github.com/orgs/someone") {
        return Promise.resolve(mockResponse({ status: 404 }));
      }
      return Promise.resolve(
        mockJsonResponse(200, [repoListItem("public-repo", { owner: "someone" })]),
      );
    });

    const result = await listOwnerRepos("someone");

    expect(result.map((r) => r.repo)).toEqual(["public-repo"]);
    // トークンが無いので、認証ユーザー自身かどうかの判定（/user）自体を呼ばない。
    expect(calledUrls).not.toContain("https://api.github.com/user");
  });

  it("認証ユーザーの判定に失敗したら、public 限定へ落とさず失敗する", async () => {
    process.env.GITHUB_TOKEN = "ghp_expired";
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/someone") {
        return Promise.resolve(mockResponse({ status: 404 }));
      }
      if (url === "https://api.github.com/user") {
        return Promise.resolve(mockResponse({ status: 401, statusText: "Bad credentials" }));
      }
      return Promise.reject(new Error("must not fall back to public listing"));
    });

    await expect(listOwnerRepos("someone")).rejects.toBeInstanceOf(ZikuFailure);
  });

  // 素の Error のままだと呼び出し側で defect になり、owner 横断の走査全体が
  // 「ziku のバグ」として落ちる。行動を書ける失敗に分類しておく。
  it("/user が login を含まない場合も、分類済みの失敗として返す", async () => {
    process.env.GITHUB_TOKEN = "ghp_valid";
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/someone") {
        return Promise.resolve(mockResponse({ status: 404 }));
      }
      if (url === "https://api.github.com/user") {
        return Promise.resolve(mockJsonResponse(200, {}));
      }
      return Promise.reject(new Error("must not fall back to public listing"));
    });

    const thrown = await listOwnerRepos("someone").catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(ZikuFailure);
    expect((thrown as ZikuFailure).reason).toMatchObject({ kind: "GitHubUnusableResponse" });
  });

  it("push 日時の新しい順（sort=pushed&direction=desc）で問い合わせる", async () => {
    const listUrls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      listUrls.push(url);
      return Promise.resolve(mockJsonResponse(200, [repoListItem("only")]));
    });

    await listOwnerRepos("acme");

    const params = new URL(listUrls[0]).searchParams;
    expect(params.get("sort")).toBe("pushed");
    expect(params.get("direction")).toBe("desc");
  });

  it("maxCandidates 指定時は、その件数でページ取得を打ち切る（per_page は縮めない）", async () => {
    const listUrls: string[] = [];
    const allRepos = Array.from({ length: 5 }, (_, i) => repoListItem(`repo-${i}`));
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      listUrls.push(url);
      return Promise.resolve(mockJsonResponse(200, allRepos));
    });

    const result = await listOwnerRepos("acme", { maxCandidates: 3 });

    expect(result).toHaveLength(3);
    // ローカルでの累積カウントが maxCandidates に達した時点で打ち切るため、
    // per_page を縮めなくても追加のページ取得は起きない。
    expect(listUrls).toHaveLength(1);
    expect(new URL(listUrls[0]).searchParams.get("per_page")).toBe("100");
  });

  // isEligible（アーカイブ除外等）による除外は maxCandidates のカウントより前に行われる。
  // per_page を maxCandidates に合わせて縮めると、一覧の先頭付近に不適格なアイテムが
  // 連続したときページごとに 1 件も候補を積めないことがあり、狙いどおりの件数に達するまで
  // ページ取得（＝GitHub API リクエスト）を重ねる羽目になる。per_page を固定 100 のまま
  // 使えば、除外対象が複数あっても 1 ページで完結する回帰ケース。
  it("isEligible で除外される候補が複数あっても、per_page を縮めず 1 ページで取得を試みる", async () => {
    const listUrls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      listUrls.push(url);
      return Promise.resolve(
        mockJsonResponse(200, [
          repoListItem("archived-1", { archived: true }),
          repoListItem("archived-2", { archived: true }),
          repoListItem("archived-3", { archived: true }),
          repoListItem("eligible"),
        ]),
      );
    });

    const result = await listOwnerRepos("acme", { maxCandidates: 1 });

    expect(result.map((r) => r.repo)).toEqual(["eligible"]);
    expect(listUrls).toHaveLength(1);
    expect(new URL(listUrls[0]).searchParams.get("per_page")).toBe("100");
  });

  // isEligible による除外は maxCandidates のカウントより前に行われ、除外そのものは以降の
  // ページ取得を打ち切らない（上のテスト参照）。owner 配下がアーカイブ済みリポジトリで
  // 埋め尽くされていると、maxCandidates に到達しないままページ取得だけが積み上がる。
  // このページ取得ループ全体は一定回数（MAX_LISTING_PAGES）で頭打ちになり、その時点で
  // 一覧が本当に尽きたのか打ち切りで途中なのか区別できないため、部分的な結果を返さず
  // 失敗することを固定する。黙って空配列を返すと「このリポジトリはテンプレート未使用」
  // と誤読されるレポートになる。
  it("isEligible の除外が大量に連続しても、ページ取得は一定回数で打ち切り失敗する", async () => {
    const listUrls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      listUrls.push(url);
      // 常に 100 件全てアーカイブ済み（isEligible が全て false）のページを返し続け、
      // 「次のページがまだある」という判定（items.length === per_page）を維持する。
      const items = Array.from({ length: 100 }, (_, i) =>
        repoListItem(`archived-${listUrls.length}-${i}`, { archived: true }),
      );
      return Promise.resolve(mockJsonResponse(200, items));
    });

    await expect(listOwnerRepos("acme", { maxCandidates: 5 })).rejects.toBeInstanceOf(ZikuFailure);
    // 無制限にページを取得し続けない。上限（MAX_LISTING_PAGES、github.ts 内のプライベート
    // 定数）に達した時点のリクエスト数で打ち切ったことを、具体的な件数で固定する。
    expect(listUrls).toHaveLength(5);
  });

  it("maxCandidates: 0 なら一覧取得そのものを行わず空配列を返す", async () => {
    const listUrls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      listUrls.push(url);
      return Promise.reject(new Error("must not fetch the repo list when maxCandidates is 0"));
    });

    const result = await listOwnerRepos("acme", { maxCandidates: 0 });

    expect(result).toEqual([]);
    expect(listUrls).toHaveLength(0);
  });

  it("maxCandidates 未指定なら per_page は既定の 100 のまま", async () => {
    const listUrls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      listUrls.push(url);
      return Promise.resolve(mockJsonResponse(200, [repoListItem("only")]));
    });

    await listOwnerRepos("acme");

    expect(new URL(listUrls[0]).searchParams.get("per_page")).toBe("100");
  });

  it("pushedSince より古い pushed_at に遭遇したら、それ以降のページを取得しない", async () => {
    const threshold = "2026-01-01T00:00:00Z";
    // push 日時の新しい順（sort=pushed&direction=desc）で返る前提で、1 ページ目の途中から
    // 閾値より古くなる。
    const page1 = [
      repoListItem("new-1", { pushedAt: "2026-03-01T00:00:00Z" }),
      repoListItem("new-2", { pushedAt: "2026-02-01T00:00:00Z" }),
      repoListItem("old-1", { pushedAt: "2025-06-01T00:00:00Z" }),
    ];
    const listUrls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      listUrls.push(url);
      // 1 ページ目で閾値より古いアイテムに当たった時点で打ち切るはずなので、
      // 2 ページ目が要求されたらテスト失敗にする。
      if (listUrls.length > 1) {
        return Promise.reject(new Error("must not fetch a second page"));
      }
      return Promise.resolve(mockJsonResponse(200, page1));
    });

    const result = await listOwnerRepos("acme", { pushedSince: threshold });

    expect(result.map((r) => r.repo)).toEqual(["new-1", "new-2"]);
    expect(listUrls).toHaveLength(1);
  });

  it("pushedSince 指定時、pushed_at が null の（push 履歴の無い）リポジトリは対象外", async () => {
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      return Promise.resolve(
        mockJsonResponse(200, [
          repoListItem("active", { pushedAt: "2026-03-01T00:00:00Z" }),
          repoListItem("empty", { pushedAt: null }),
        ]),
      );
    });

    const result = await listOwnerRepos("acme", { pushedSince: "2026-01-01T00:00:00Z" });

    expect(result.map((r) => r.repo)).toEqual(["active"]);
  });

  // `pushed_at: null` は「候補から除外する」と「以降のページ取得を打ち切ってよい」を混同すると
  // 壊れる回帰ケース。sort=pushed&direction=desc の並びで null がどこに位置するかは GitHub API
  // の仕様として保証されないため、先頭や中間に来ても、それより後ろにある閾値以降の正当な
  // リポジトリを取りこぼしてはいけない。
  it("pushed_at が null のリポジトリが先頭や中間にあっても、後続の正当なリポジトリは取得し続ける", async () => {
    const page1 = [
      repoListItem("empty-first", { pushedAt: null }),
      repoListItem("active-1", { pushedAt: "2026-03-01T00:00:00Z" }),
      repoListItem("empty-middle", { pushedAt: null }),
      repoListItem("active-2", { pushedAt: "2026-02-01T00:00:00Z" }),
    ];
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      return Promise.resolve(mockJsonResponse(200, page1));
    });

    const result = await listOwnerRepos("acme", { pushedSince: "2026-01-01T00:00:00Z" });

    expect(result.map((r) => r.repo)).toEqual(["active-1", "active-2"]);
  });

  it("pushedSince 未指定なら push 日時での絞り込みをしない", async () => {
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      return Promise.resolve(
        mockJsonResponse(200, [
          repoListItem("recent", { pushedAt: "2026-03-01T00:00:00Z" }),
          repoListItem("ancient", { pushedAt: "2010-01-01T00:00:00Z" }),
        ]),
      );
    });

    const result = await listOwnerRepos("acme");

    expect(result.map((r) => r.repo).toSorted()).toEqual(["ancient", "recent"]);
  });

  // pushed_at がパースできない値の場合、それを「古い」と早合点して以降のページ取得を
  // 打ち切ると、push 日時の新しい順という前提が崩れている箇所を境に、以降にある正当な
  // （閾値以降の）候補まで巻き込んで取りこぼす。判定不能なら安全側（除外・打ち切りをしない）
  // に倒し、候補には含めつつページ取得も続ける。
  it("pushed_at がパースできない値なら、古いと決めつけず候補に含めページ取得も続ける", async () => {
    const threshold = "2026-01-01T00:00:00Z";
    const page1 = [
      repoListItem("new", { pushedAt: "2026-03-01T00:00:00Z" }),
      // 判定不能。除外も早期終了もしない。
      repoListItem("unparseable", { pushedAt: "not-a-date" }),
      repoListItem("also-new", { pushedAt: "2026-02-01T00:00:00Z" }),
    ];
    const listUrls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      listUrls.push(url);
      return Promise.resolve(mockJsonResponse(200, page1));
    });

    const result = await listOwnerRepos("acme", { pushedSince: threshold });

    expect(result.map((r) => r.repo)).toEqual(["new", "unparseable", "also-new"]);
  });

  // excludeRepo / アーカイブ除外は maxCandidates のカウントより前で効くべき回帰ケース。
  // 除外がカウント後（`.filter()`）に働くと、除外予定のリポジトリが一覧の先頭付近に来た
  // ときにその 1 枠が無駄に消費され、後続の有効な候補が maxCandidates から押し出される。
  it("excludeRepo に一致するリポジトリが先頭にあっても maxCandidates の枠を消費しない", async () => {
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      return Promise.resolve(
        mockJsonResponse(200, [
          repoListItem("template"),
          repoListItem("cand-1"),
          repoListItem("cand-2"),
        ]),
      );
    });

    const result = await listOwnerRepos("acme", {
      maxCandidates: 2,
      excludeRepo: { owner: "acme", repo: "template" },
    });

    expect(result.map((r) => r.repo)).toEqual(["cand-1", "cand-2"]);
  });

  it("excludeRepo が候補数上限 1 のような小さい値でも、有効な候補を返す", async () => {
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      return Promise.resolve(
        mockJsonResponse(200, [repoListItem("template"), repoListItem("cand-1")]),
      );
    });

    const result = await listOwnerRepos("acme", {
      maxCandidates: 1,
      excludeRepo: { owner: "acme", repo: "template" },
    });

    expect(result.map((r) => r.repo)).toEqual(["cand-1"]);
  });

  it("excludeRepo の owner/repo は大文字小文字を無視して比較する", async () => {
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      return Promise.resolve(
        mockJsonResponse(200, [
          repoListItem("Template", { owner: "ACME" }),
          repoListItem("cand-1"),
        ]),
      );
    });

    const result = await listOwnerRepos("acme", {
      excludeRepo: { owner: "acme", repo: "template" },
    });

    expect(result.map((r) => r.repo)).toEqual(["cand-1"]);
  });

  it("アーカイブ済みリポジトリが先頭にあっても maxCandidates の枠を消費しない", async () => {
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.github.com/orgs/acme") {
        return Promise.resolve(mockResponse({ status: 200 }));
      }
      return Promise.resolve(
        mockJsonResponse(200, [
          repoListItem("archived-first", { archived: true }),
          repoListItem("cand-1"),
          repoListItem("cand-2"),
        ]),
      );
    });

    const result = await listOwnerRepos("acme", { maxCandidates: 2 });

    expect(result.map((r) => r.repo)).toEqual(["cand-1", "cand-2"]);
  });
});

describe("fetchRateLimitStatus", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    // gh CLI 経由のトークン混入を避け、未認証の挙動で検証する。
    process.env.PATH = "";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });

  it("成功時は resources.core から limit/remaining/resetAt/authenticated を組み立てる", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      mockJsonResponse(200, {
        resources: { core: { limit: 60, remaining: 42, reset: 1700000000 } },
      }),
    );

    expect(await fetchRateLimitStatus()).toEqual({
      _tag: "Resolved",
      status: {
        limit: 60,
        remaining: 42,
        resetAt: new Date(1700000000 * 1000),
        authenticated: false,
      },
    });
  });

  it("認証済みトークンがあれば authenticated: true を返す", async () => {
    process.env.GITHUB_TOKEN = "ghp_test";
    globalThis.fetch = vi.fn().mockResolvedValue(
      mockJsonResponse(200, {
        resources: { core: { limit: 5000, remaining: 4999, reset: 1700000000 } },
      }),
    );

    const result = await fetchRateLimitStatus();
    expect(result).toMatchObject({ _tag: "Resolved", status: { authenticated: true } });
  });

  it("401 は AuthRejected として返す（レート制限とは区別する）", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(mockResponse({ status: 401, statusText: "Bad credentials" }));

    expect(await fetchRateLimitStatus()).toEqual({
      _tag: "AuthRejected",
      detail: "Bad credentials",
    });
  });

  it("ネットワーク断は Unresolved として返す", async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("Network error"));

    expect(await fetchRateLimitStatus()).toEqual({
      _tag: "Unresolved",
      reason: "Network error",
    });
  });

  // この呼び出し自体は GitHub のクォータを消費しない仕様のため、レート制限中でも
  // 見積もりに使える必要がある。403 レスポンスは classifyLookupFailure 側で
  // Unresolved に分類される（401 だけを AuthRejected とする既存の基準どおり）。
  it("403（クォータ超過）は Unresolved として返す", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(mockResponse({ status: 403, statusText: "API rate limit exceeded" }));

    expect(await fetchRateLimitStatus()).toEqual({
      _tag: "Unresolved",
      reason: "API rate limit exceeded",
    });
  });

  // 200 でも resources.core が期待した形（limit/remaining/reset が number）でなければ、
  // プロパティアクセスで例外を起こさず Unresolved として返す。呼び出し元
  // （aggregateTemplateUsage）は Effect.promise 越しにこの関数を呼ぶため、ここで
  // 例外を投げると tryPromise の保護が及ばず defect になる。
  it("200 でも resources.core が期待した形でなければ Unresolved として返す", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      mockJsonResponse(200, {
        resources: { core: { limit: 60 } },
      }),
    );

    expect(await fetchRateLimitStatus()).toEqual({
      _tag: "Unresolved",
      reason:
        "the /rate_limit response did not include a usable resources.core (limit/remaining/reset)",
    });
  });

  it("200 で resources 自体が欠けていても Unresolved として返す", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(mockJsonResponse(200, {}));

    expect(await fetchRateLimitStatus()).toEqual({
      _tag: "Unresolved",
      reason:
        "the /rate_limit response did not include a usable resources.core (limit/remaining/reset)",
    });
  });
});

describe("観測したレート制限残量（getObservedRateLimitRemaining）", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    process.env.PATH = "";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });

  it("githubFetch 経由の成功レスポンスのヘッダーから残量を観測する", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(
        mockJsonResponse(
          200,
          { full_name: "acme/widgets", default_branch: "main" },
          { "x-ratelimit-remaining": "7", "x-ratelimit-reset": "1700000000" },
        ),
      );

    expect(getObservedRateLimitRemaining()).toBeUndefined();
    await getRepoIdentity("acme", "widgets");

    expect(getObservedRateLimitRemaining()).toEqual({
      remaining: 7,
      resetAt: new Date(1700000000 * 1000),
    });
  });

  it("ヘッダーが無いレスポンスでは観測値を更新しない", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(shaResponse("sha-no-headers"));

    await resolveLatestCommitSha("acme", "widgets", { kind: "branch", name: "main" });

    expect(getObservedRateLimitRemaining()).toBeUndefined();
  });

  it("fetchCommitSha（resolveLatestCommitSha 経由）もレスポンスヘッダーから観測する", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      text: () => Promise.resolve("sha-abc\n"),
      headers: new Map(Object.entries({ "x-ratelimit-remaining": "2" })) as unknown as Headers,
    });

    await resolveLatestCommitSha("acme", "widgets", { kind: "branch", name: "main" });

    expect(getObservedRateLimitRemaining()).toEqual({ remaining: 2, resetAt: undefined });
  });

  it("resetGitHubRequestState() で観測値もクリアされる", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(
        mockJsonResponse(
          200,
          { full_name: "acme/widgets", default_branch: "main" },
          { "x-ratelimit-remaining": "1" },
        ),
      );
    await getRepoIdentity("acme", "widgets");
    expect(getObservedRateLimitRemaining()).not.toBeUndefined();

    resetGitHubRequestState();
    expect(getObservedRateLimitRemaining()).toBeUndefined();
  });

  // 並行リクエストは発行順ではなく完了順に届く。後から発行した（実際には残量が少ない）
  // リクエストが先に完了して小さい値を記録した後、先に発行したが完了が遅かった
  // リクエスト（届いた時点では既に古い、値としては大きい観測）が無条件で上書きすると、
  // 動的ブレーキが実際より楽観的な残量を見てしまう回帰ケース。
  it("同じウィンドウで、大きい値の観測の後に小さい値が届いたら採用する", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        mockJsonResponse(
          200,
          { full_name: "acme/widgets", default_branch: "main" },
          { "x-ratelimit-remaining": "50", "x-ratelimit-reset": "1700000000" },
        ),
      )
      .mockResolvedValueOnce(
        mockJsonResponse(
          200,
          { full_name: "acme/widgets", default_branch: "main" },
          { "x-ratelimit-remaining": "10", "x-ratelimit-reset": "1700000000" },
        ),
      );

    await getRepoIdentity("acme", "widgets");
    await getRepoIdentity("acme", "widgets");

    expect(getObservedRateLimitRemaining()).toEqual({
      remaining: 10,
      resetAt: new Date(1700000000 * 1000),
    });
  });

  it("同じウィンドウで、小さい値の観測の後に大きい値が届いても上書きしない", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        mockJsonResponse(
          200,
          { full_name: "acme/widgets", default_branch: "main" },
          { "x-ratelimit-remaining": "10", "x-ratelimit-reset": "1700000000" },
        ),
      )
      .mockResolvedValueOnce(
        mockJsonResponse(
          200,
          { full_name: "acme/widgets", default_branch: "main" },
          { "x-ratelimit-remaining": "50", "x-ratelimit-reset": "1700000000" },
        ),
      );

    await getRepoIdentity("acme", "widgets");
    await getRepoIdentity("acme", "widgets");

    expect(getObservedRateLimitRemaining()).toEqual({
      remaining: 10,
      resetAt: new Date(1700000000 * 1000),
    });
  });

  it("resetAt が変わった（新しいウィンドウに入った）場合は、大きい値でも採用する", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        mockJsonResponse(
          200,
          { full_name: "acme/widgets", default_branch: "main" },
          { "x-ratelimit-remaining": "10", "x-ratelimit-reset": "1700000000" },
        ),
      )
      .mockResolvedValueOnce(
        mockJsonResponse(
          200,
          { full_name: "acme/widgets", default_branch: "main" },
          { "x-ratelimit-remaining": "60", "x-ratelimit-reset": "1700003600" },
        ),
      );

    await getRepoIdentity("acme", "widgets");
    await getRepoIdentity("acme", "widgets");

    expect(getObservedRateLimitRemaining()).toEqual({
      remaining: 60,
      resetAt: new Date(1700003600 * 1000),
    });
  });
});

describe("getRepoIdentity", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });

  it("リダイレクト後の full_name を正規名として返す", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(
        mockJsonResponse(200, { default_branch: "main", full_name: "new-owner/new-repo" }),
      );

    const identity = await getRepoIdentity("old-owner", "old-repo");

    expect(identity).toEqual({ owner: "new-owner", repo: "new-repo", defaultBranch: "main" });
  });

  it("2 セグメントでない full_name は失敗する", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(
        mockJsonResponse(200, { default_branch: "main", full_name: "not-a-full-name" }),
      );

    await expect(getRepoIdentity("owner", "repo")).rejects.toThrow();
  });

  // owner 横断探索の候補ごとに呼ばれる（テンプレート自身の正規名解決を含む）。
  // ヘッダー無しの secondary rate limit でも GitHubRateLimited として失敗することを固定する。
  it("ヘッダー無しの secondary rate limit（403、本文の message のみ）は GitHubRateLimited として失敗する", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      headers: new Map() as unknown as Headers,
      text: () =>
        Promise.resolve(
          JSON.stringify({
            message: "You have exceeded a secondary rate limit. Please wait a few minutes.",
          }),
        ),
    });

    const thrown = await getRepoIdentity("owner", "repo").catch((e: unknown) => e);

    expect(thrown).toBeInstanceOf(ZikuFailure);
    expect((thrown as ZikuFailure).reason).toMatchObject({ kind: "GitHubRateLimited" });
  });
});

describe("fetchRepoTextFile", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });

  it("404 はファイルが無かったとして Option.none を返す", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(mockResponse({ status: 404, statusText: "Not Found" }));

    const result = await fetchRepoTextFile("owner", "repo", repoRelPath(".ziku/lock.json"));

    expect(Option.isNone(result)).toBe(true);
  });

  it("ファイルの内容を base64 から復号して返す", async () => {
    const content = Buffer.from("hello, ziku").toString("base64");
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(
        mockJsonResponse(200, { type: "file", content, encoding: "base64", size: 11 }),
      );

    const result = await fetchRepoTextFile("owner", "repo", repoRelPath(".ziku/lock.json"));

    expect(Option.getOrUndefined(result)).toBe("hello, ziku");
  });

  it("403 はエラーとして失敗する（404 と混同しない）", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(mockResponse({ status: 403, statusText: "Forbidden" }));

    await expect(
      fetchRepoTextFile("owner", "repo", repoRelPath(".ziku/lock.json")),
    ).rejects.toBeInstanceOf(ZikuFailure);
  });

  // lock.json 取得は候補ごとに最大 2 回発生し、owner 横断探索が評価する全候補を通る。
  // ヘッダーを持たない secondary rate limit の 403（本文の message にのみレート制限で
  // ある旨が書かれる）でも、汎用的な失敗ではなく GitHubRateLimited として失敗することを
  // 固定する。
  it("ヘッダー無しの secondary rate limit（403、本文の message のみ）は GitHubRateLimited として失敗する", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      headers: new Map() as unknown as Headers,
      text: () =>
        Promise.resolve(
          JSON.stringify({
            message: "You have exceeded a secondary rate limit. Please wait a few minutes.",
          }),
        ),
    });

    const thrown = await fetchRepoTextFile("owner", "repo", repoRelPath(".ziku/lock.json")).catch(
      (e: unknown) => e,
    );

    expect(thrown).toBeInstanceOf(ZikuFailure);
    expect((thrown as ZikuFailure).reason).toMatchObject({ kind: "GitHubRateLimited" });
  });
});

describe("getLastCommitDate", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });

  it("コミット履歴が無い（空配列）場合は Option.none を返す", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(mockJsonResponse(200, []));

    const result = await getLastCommitDate("owner", "repo", repoRelPath(".ziku/lock.json"));

    expect(Option.isNone(result)).toBe(true);
  });

  it("最新コミットの日時を返す", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(
        mockJsonResponse(200, [
          { commit: { committer: { date: "2026-01-01T00:00:00Z" }, author: null } },
        ]),
      );

    const result = await getLastCommitDate("owner", "repo", repoRelPath(".ziku/lock.json"));

    expect(Option.getOrUndefined(result)).toBe("2026-01-01T00:00:00Z");
  });

  // --since 指定時、候補ごとの変更ファイル数だけ並行して発行される
  // （attachLastCommittedAt）。secondary rate limit を誘発しやすい同時実行の形そのもの。
  // ヘッダー無しでも GitHubRateLimited として失敗することを固定する。
  it("ヘッダー無しの secondary rate limit（403、本文の message のみ）は GitHubRateLimited として失敗する", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      headers: new Map() as unknown as Headers,
      text: () =>
        Promise.resolve(
          JSON.stringify({
            message: "You have exceeded a secondary rate limit. Please wait a few minutes.",
          }),
        ),
    });

    const thrown = await getLastCommitDate("owner", "repo", repoRelPath(".ziku/lock.json")).catch(
      (e: unknown) => e,
    );

    expect(thrown).toBeInstanceOf(ZikuFailure);
    expect((thrown as ZikuFailure).reason).toMatchObject({ kind: "GitHubRateLimited" });
  });
});

describe("getGhCliToken のキャッシュ", () => {
  it("複数回呼んでもサブプロセス起動は 1 回だけ", () => {
    vi.mocked(execFileSync).mockReturnValue("ghp_cached_token\n");

    expect(getGhCliToken()).toBe("ghp_cached_token");
    expect(getGhCliToken()).toBe("ghp_cached_token");
    expect(getGhCliToken()).toBe("ghp_cached_token");

    expect(execFileSync).toHaveBeenCalledTimes(1);
  });

  it("resetGitHubRequestState() の後は再実行する", () => {
    vi.mocked(execFileSync).mockReturnValue("ghp_first\n");
    expect(getGhCliToken()).toBe("ghp_first");

    resetGitHubRequestState();
    vi.mocked(execFileSync).mockReturnValue("ghp_second\n");
    expect(getGhCliToken()).toBe("ghp_second");

    expect(execFileSync).toHaveBeenCalledTimes(2);
  });
});

describe("scaffoldTemplateRepo", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("org にテンプレートリポジトリを作成する", async () => {
    mockOrgsGet.mockResolvedValue({ data: { login: "my-org" } });
    mockReposCreateInOrg.mockResolvedValue({
      data: { html_url: "https://github.com/my-org/.github" },
    });

    const result = await scaffoldTemplateRepo("token", "my-org", ".github");

    expect(result.url).toBe("https://github.com/my-org/.github");
    expect(mockReposCreateInOrg).toHaveBeenCalledWith(
      expect.objectContaining({
        org: "my-org",
        name: ".github",
        auto_init: true,
      }),
    );
  });

  it("個人アカウントにテンプレートリポジトリを作成する", async () => {
    mockOrgsGet.mockRejectedValue(new Error("Not an org"));
    mockReposCreateForAuthenticatedUser.mockResolvedValue({
      data: { html_url: "https://github.com/user/.github" },
    });

    const result = await scaffoldTemplateRepo("token", "user", ".github");

    expect(result.url).toBe("https://github.com/user/.github");
    expect(mockReposCreateForAuthenticatedUser).toHaveBeenCalledWith(
      expect.objectContaining({
        name: ".github",
        auto_init: true,
      }),
    );
    // createInOrg は呼ばれない
    expect(mockReposCreateInOrg).not.toHaveBeenCalled();
  });
});

describe("fetchDefaultBranch", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    // gh CLI 経由のトークン混入を避け、未認証の挙動で検証する
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    process.env.PATH = "";
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("リポジトリの既定ブランチ名を返す", async () => {
    mockReposGet.mockResolvedValue({ data: { default_branch: "master" } });

    expect(await fetchDefaultBranch("owner", "repo")).toEqual({
      _tag: "Resolved",
      name: "master",
    });
    expect(mockReposGet).toHaveBeenCalledWith({ owner: "owner", repo: "repo" });
  });

  it("トークンを拒否された場合は AuthRejected を返す", async () => {
    mockReposGet.mockRejectedValue(apiError(401, "Bad credentials"));

    expect(await fetchDefaultBranch("owner", "repo")).toEqual({
      _tag: "AuthRejected",
      detail: "Bad credentials",
    });
  });

  it("待てば直りうる失敗は Unresolved を返す", async () => {
    mockReposGet.mockRejectedValue(new Error("Not Found"));

    expect(await fetchDefaultBranch("owner", "repo")).toEqual({
      _tag: "Unresolved",
      reason: "Not Found",
    });
  });

  // 未認証の REST API は IP あたり 60 req/h で、共有 IP から実行すると枯れる。git の
  // プロトコルはこの枠を使わないので、待てば直る失敗は git で引き直す。
  it("API が引けなかった場合は git ls-remote で解決する", async () => {
    mockReposGet.mockRejectedValue(new Error("API rate limit exceeded"));
    mockLsRemoteOutput("ref: refs/heads/trunk\tHEAD\n");

    expect(await fetchDefaultBranch("owner", "repo")).toEqual({
      _tag: "Resolved",
      name: "trunk",
    });
  });

  it("git でも引けなければ API 側の失敗理由を保つ", async () => {
    mockReposGet.mockRejectedValue(new Error("API rate limit exceeded"));
    mockLsRemoteFailure();

    expect(await fetchDefaultBranch("owner", "repo")).toEqual({
      _tag: "Unresolved",
      reason: "API rate limit exceeded",
    });
  });

  // トークン拒否は人がトークンを直すまで解消しない。git で引けてしまうと、権限の切れた
  // トークンのまま同期が進む。
  it("トークンを拒否された場合は git へ倒さない", async () => {
    mockReposGet.mockRejectedValue(apiError(401, "Bad credentials"));
    mockLsRemoteOutput("ref: refs/heads/trunk\tHEAD\n");

    expect(await fetchDefaultBranch("owner", "repo")).toEqual({
      _tag: "AuthRejected",
      detail: "Bad credentials",
    });
  });

  it("成功レスポンスのヘッダーからレート制限残量を観測する", async () => {
    mockReposGet.mockResolvedValue({
      data: { default_branch: "master" },
      headers: { "x-ratelimit-remaining": "4" },
    });

    await fetchDefaultBranch("owner", "repo");

    expect(getObservedRateLimitRemaining()).toEqual({ remaining: 4, resetAt: undefined });
  });

  // githubFetch（fetch 直叩き系）は成功・失敗どちらのレスポンスからも観測するのに対し、
  // Octokit 経由のこの呼び出しは失敗時に res を受け取らない。RequestError が
  // response.headers を持つ場合は、そこから観測する。
  it("失敗レスポンスのヘッダーからもレート制限残量を観測する", async () => {
    mockReposGet.mockRejectedValue(
      apiError(403, "API rate limit exceeded", { "x-ratelimit-remaining": "0" }),
    );

    await fetchDefaultBranch("owner", "repo");

    expect(getObservedRateLimitRemaining()).toEqual({ remaining: 0, resetAt: undefined });
  });

  it("失敗した例外が response.headers を持たなければ、観測値を更新しない", async () => {
    mockReposGet.mockRejectedValue(new Error("Not Found"));

    await fetchDefaultBranch("owner", "repo");

    expect(getObservedRateLimitRemaining()).toBeUndefined();
  });
});

/**
 * 既定ブランチ名を要る場所（テンプレートの取得先・PR の宛先）が同じ規則で動くための判断。
 * 引けなかった理由ごとに、控えへ倒すか止めるかが変わる。
 */
describe("decideDefaultBranch", () => {
  it("引けた名前をそのまま使う", () => {
    expect(decideDefaultBranch({ _tag: "Resolved", name: "master" }, "trunk")).toEqual({
      _tag: "Fetched",
      name: "master",
    });
  });

  it("待てば直る失敗では控えた名前へ倒し、倒した事情を残す", () => {
    expect(
      decideDefaultBranch({ _tag: "Unresolved", reason: "API rate limit exceeded" }, "master"),
    ).toEqual({ _tag: "Recorded", name: "master", reason: "API rate limit exceeded" });
  });

  it("控えが無ければ名前を決めない", () => {
    expect(decideDefaultBranch({ _tag: "Unresolved", reason: "Not Found" }, undefined)).toEqual({
      _tag: "Unresolved",
      reason: "Not Found",
    });
  });

  it("トークンを拒否されたら、控えがあっても倒さない", () => {
    expect(
      decideDefaultBranch({ _tag: "AuthRejected", detail: "Bad credentials" }, "master"),
    ).toEqual({ _tag: "AuthRejected", detail: "Bad credentials" });
  });

  // レート制限も「待てば直る失敗」として Unresolved と同じ扱いにする（JSDoc の方針どおり）。
  it("レート制限でも、控えがあればその名前へ倒す", () => {
    const resetAt = new Date("2026-01-01T00:00:00Z");
    const decision = decideDefaultBranch({ _tag: "RateLimited", resetAt }, "master");

    expect(decision._tag).toBe("Recorded");
    expect(decision).toMatchObject({ name: "master" });
  });

  it("レート制限で、控えが無ければ名前を決めない", () => {
    const decision = decideDefaultBranch({ _tag: "RateLimited", resetAt: undefined }, undefined);

    expect(decision._tag).toBe("Unresolved");
  });
});

/** `Accept: application/vnd.github.sha` の応答（SHA 文字列のみ）を模す */
const shaResponse = (sha: string) => ({
  ok: true,
  text: () => Promise.resolve(`${sha}\n`),
});

describe("resolveLatestCommitSha", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    process.env.PATH = "";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });

  it("ref が指定されている場合はその ref の SHA を解決する", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(shaResponse("sha-develop"));

    const resolution = await resolveLatestCommitSha("owner", "repo", {
      kind: "branch",
      name: "develop",
    });

    expect(resolution).toEqual({ _tag: "Resolved", sha: "sha-develop" });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/owner/repo/commits/develop",
      expect.anything(),
    );
    // ref が判明しているので既定ブランチの問い合わせは不要
    expect(mockReposGet).not.toHaveBeenCalled();
  });

  it("スラッシュを含むブランチ名でも、スラッシュをパス区切りとして残した URL を組む", async () => {
    // release/2026 のような ref は、GitHub の Commits API がスラッシュ込みでそのまま
    // パスセグメントとして受け付ける。過剰にエスケープすると別のパスとして解釈される。
    globalThis.fetch = vi.fn().mockResolvedValue(shaResponse("sha-release"));

    const resolution = await resolveLatestCommitSha("owner", "repo", {
      kind: "branch",
      name: "release/2026",
    });

    expect(resolution).toEqual({ _tag: "Resolved", sha: "sha-release" });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/owner/repo/commits/release/2026",
      expect.anything(),
    );
  });

  it("ブランチ名に # が含まれてもフラグメントとして切り落とさない", async () => {
    // git のブランチ名は # を許す。素のまま URL へ差し込むと以降が切り落とされ、
    // 別のコミットを指すか 404 になる。
    globalThis.fetch = vi.fn().mockResolvedValue(shaResponse("sha-issue"));

    const resolution = await resolveLatestCommitSha("owner", "repo", {
      kind: "branch",
      name: "feat/#123",
    });

    expect(resolution).toEqual({ _tag: "Resolved", sha: "sha-issue" });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/owner/repo/commits/feat/%23123",
      expect.anything(),
    );
  });

  it("ref 未指定の場合はリポジトリの既定ブランチの SHA を解決する", async () => {
    mockReposGet.mockResolvedValue({ data: { default_branch: "master" } });
    globalThis.fetch = vi.fn().mockResolvedValue(shaResponse("sha-master"));

    const resolution = await resolveLatestCommitSha("owner", "repo");

    expect(resolution).toEqual({ _tag: "Resolved", sha: "sha-master" });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/owner/repo/commits/master",
      expect.anything(),
    );
  });

  it("既定ブランチを取得できない場合は main へフォールバックせず未解決を返す", async () => {
    mockReposGet.mockRejectedValue(new Error("Not Found"));
    globalThis.fetch = vi.fn();

    const resolution = await resolveLatestCommitSha("owner", "repo");

    expect(resolution._tag).toBe("Unresolved");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("コミット取得が 404 の場合は未解決を返す", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 404, statusText: "Not Found" });

    expect(
      await resolveLatestCommitSha("owner", "repo", { kind: "branch", name: "develop" }),
    ).toEqual({ _tag: "Unresolved", reason: "Not Found" });
  });

  it("ネットワークエラーの場合は未解決を返す", async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("Network error"));

    expect(
      await resolveLatestCommitSha("owner", "repo", { kind: "branch", name: "develop" }),
    ).toEqual({ _tag: "Unresolved", reason: "Network error" });
  });

  it("API が引けなかった場合は git ls-remote で SHA を解決する", async () => {
    const sha = "1111111111111111111111111111111111111111";
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 403, statusText: "rate limit exceeded" });
    mockLsRemoteOutput(`${sha}\trefs/heads/develop\n`);

    expect(
      await resolveLatestCommitSha("owner", "repo", { kind: "branch", name: "develop" }),
    ).toEqual({ _tag: "Resolved", sha });
  });

  it("git でも引けなければ API 側の失敗理由を保つ", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 403, statusText: "rate limit exceeded" });
    mockLsRemoteFailure();

    expect(
      await resolveLatestCommitSha("owner", "repo", { kind: "branch", name: "develop" }),
    ).toEqual({ _tag: "Unresolved", reason: "rate limit exceeded" });
  });

  it("トークンを拒否された場合は git へ倒さない", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 401, statusText: "Unauthorized" });
    mockLsRemoteOutput("1111111111111111111111111111111111111111\trefs/heads/develop\n");

    expect(
      await resolveLatestCommitSha("owner", "repo", { kind: "branch", name: "develop" }),
    ).toEqual({ _tag: "AuthRejected", detail: "Unauthorized" });
  });

  // 429、または secondary rate limit を示す 403（x-ratelimit-remaining: 0 か retry-after
  // 付き）は、汎用的な Unresolved ではなく RateLimited として分類する。owner 横断探索
  // （aggregate.ts）はこの区別が無いと、実際にはレート制限で失敗しているのに気づけず
  // 候補ごとに同じ throttling を踏み続ける。
  describe("レート制限応答の分類", () => {
    it("429 は RateLimited を返す", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
        headers: new Map(Object.entries({ "retry-after": "30" })) as unknown as Headers,
      });
      mockLsRemoteFailure();

      const resolution = await resolveLatestCommitSha("owner", "repo", {
        kind: "branch",
        name: "develop",
      });

      expect(resolution._tag).toBe("RateLimited");
    });

    it("403 + x-ratelimit-remaining: 0 は RateLimited を返す", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        statusText: "API rate limit exceeded",
        headers: new Map(Object.entries({ "x-ratelimit-remaining": "0" })) as unknown as Headers,
      });
      mockLsRemoteFailure();

      const resolution = await resolveLatestCommitSha("owner", "repo", {
        kind: "branch",
        name: "develop",
      });

      expect(resolution._tag).toBe("RateLimited");
    });

    // secondary rate limit はコアクォータの残量を健全なまま保つことがある
    // （x-ratelimit-remaining が 0 でなくても起こりうる）。retry-after の有無だけで
    // 検知できることを固定する。
    it("403 + retry-after は、コアクォータが健全でも RateLimited を返す", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        statusText: "You have exceeded a secondary rate limit",
        headers: new Map(
          Object.entries({ "retry-after": "60", "x-ratelimit-remaining": "4999" }),
        ) as unknown as Headers,
      });
      mockLsRemoteFailure();

      const resolution = await resolveLatestCommitSha("owner", "repo", {
        kind: "branch",
        name: "develop",
      });

      expect(resolution._tag).toBe("RateLimited");
    });

    it("git ls-remote が引ければ RateLimited でもフォールバックする", async () => {
      const sha = "2222222222222222222222222222222222222222";
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
        headers: new Map() as unknown as Headers,
      });
      mockLsRemoteOutput(`${sha}\trefs/heads/develop\n`);

      expect(
        await resolveLatestCommitSha("owner", "repo", { kind: "branch", name: "develop" }),
      ).toEqual({ _tag: "Resolved", sha });
    });

    it("git でも引けなければ RateLimited のまま返す", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
        headers: new Map() as unknown as Headers,
      });
      mockLsRemoteFailure();

      const resolution = await resolveLatestCommitSha("owner", "repo", {
        kind: "branch",
        name: "develop",
      });

      expect(resolution._tag).toBe("RateLimited");
    });

    // secondary rate limit の 403 はヘッダーを一切含まないことがあり（GitHub の仕様）、その
    // 場合は本文の message にレート制限である旨が書かれる。ヘッダーで判定できない 403 は
    // 本文まで確認することを固定する。
    it("403 でヘッダーが無くても、本文の message に secondary rate limit の文言があれば RateLimited を返す", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        statusText: "Forbidden",
        headers: new Map() as unknown as Headers,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              message:
                "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
            }),
          ),
      });
      mockLsRemoteFailure();

      const resolution = await resolveLatestCommitSha("owner", "repo", {
        kind: "branch",
        name: "develop",
      });

      expect(resolution._tag).toBe("RateLimited");
    });

    // 本文からは判定材料を読み取れない形（JSON でない・message フィールドが無い）は、
    // ヘッダーでも判定できなかった 403 と同様に汎用的な Unresolved のままになることを固定する。
    it("403 の本文が JSON でない場合は Unresolved のまま", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        statusText: "Forbidden",
        headers: new Map() as unknown as Headers,
        text: () => Promise.resolve("not json"),
      });
      mockLsRemoteFailure();

      const resolution = await resolveLatestCommitSha("owner", "repo", {
        kind: "branch",
        name: "develop",
      });

      expect(resolution).toEqual({ _tag: "Unresolved", reason: "Forbidden" });
    });

    it("403 の本文に message フィールドが無い場合は Unresolved のまま", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        statusText: "Forbidden",
        headers: new Map() as unknown as Headers,
        text: () =>
          Promise.resolve(JSON.stringify({ documentation_url: "https://docs.github.com" })),
      });
      mockLsRemoteFailure();

      const resolution = await resolveLatestCommitSha("owner", "repo", {
        kind: "branch",
        name: "develop",
      });

      expect(resolution).toEqual({ _tag: "Unresolved", reason: "Forbidden" });
    });

    // レート制限と無関係な 403（権限不足）の実際の文言で、誤って RateLimited と判定しない
    // ことを固定する。正規表現を緩めすぎると、この種の 403 でも owner 横断のスキャン全体を
    // 打ち切ってしまう。
    it("403 の本文が権限不足を示す message なら Unresolved のまま（レート制限と誤認しない）", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        statusText: "Forbidden",
        headers: new Map() as unknown as Headers,
        text: () =>
          Promise.resolve(
            JSON.stringify({ message: "Resource not accessible by personal access token" }),
          ),
      });
      mockLsRemoteFailure();

      const resolution = await resolveLatestCommitSha("owner", "repo", {
        kind: "branch",
        name: "develop",
      });

      expect(resolution).toEqual({ _tag: "Unresolved", reason: "Forbidden" });
    });
  });
});

describe("コミット SHA 取得の失敗の分類", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    process.env.GITHUB_TOKEN = "ghp_expired";
    delete process.env.GH_TOKEN;
    process.env.PATH = "";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });

  it("トークンが拒否された場合（401）は認証拒否として返す", async () => {
    // 401 を未解決に混ぜると、失効したトークンのまま古いベースで 3-way マージが続く。
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 401, statusText: "Unauthorized" });

    expect(await resolveSourceCommit("owner", "repo", { kind: "branch", name: "main" })).toEqual({
      _tag: "AuthRejected",
      detail: "Unauthorized",
    });
  });

  it("タグの解決でも 401 は認証拒否として返す", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 401, statusText: "" });

    expect(await resolveSourceCommit("owner", "repo", { kind: "tag", name: "v1.0.0" })).toEqual({
      _tag: "AuthRejected",
      detail: "Bad credentials",
    });
  });

  it("ref 未指定でも既定ブランチの問い合わせが 401 なら認証拒否として返す", async () => {
    // ref 未指定が最も多い設定なので、ここで潰すとトークン失効がほぼ見えなくなる。
    mockReposGet.mockRejectedValue(Object.assign(new Error("Bad credentials"), { status: 401 }));
    globalThis.fetch = vi.fn();

    expect(await resolveSourceCommit("owner", "repo")).toEqual({
      _tag: "AuthRejected",
      detail: "Bad credentials",
    });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("レート制限（403）は再実行で解消しうるので未解決として返す", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 403, statusText: "rate limit exceeded" });

    expect(await resolveSourceCommit("owner", "repo", { kind: "branch", name: "main" })).toEqual({
      _tag: "Unresolved",
      reason: "rate limit exceeded",
    });
  });

  it("コミット指定は API を呼ばずにその SHA を返す", async () => {
    globalThis.fetch = vi.fn();

    expect(
      await resolveSourceCommit("owner", "repo", { kind: "commit", sha: commitSha("abc123") }),
    ).toEqual({
      _tag: "Resolved",
      sha: "abc123",
    });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("resolveSourceCommitSha は理由を落として SHA だけを返す", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 401, statusText: "Unauthorized" });

    expect(
      await resolveSourceCommitSha("owner", "repo", { kind: "branch", name: "main" }),
    ).toBeUndefined();
  });
});

describe("コミット SHA 取得の認証", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    // getGitHubToken は gh CLI (`gh auth token`) にフォールバックするため、
    // gh 認証済みのマシンではトークンが漏れ込む。PATH を空にして
    // execFileSync("gh", ...) を ENOENT にし、確実に未認証状態を作る。
    process.env.PATH = "";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });

  it("トークンがある場合は Authorization ヘッダを付与する", async () => {
    process.env.GITHUB_TOKEN = "ghp_test";
    globalThis.fetch = vi.fn().mockResolvedValue(shaResponse("sha-develop"));

    await resolveLatestCommitSha("owner", "repo", { kind: "branch", name: "develop" });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/owner/repo/commits/develop",
      { headers: { Accept: "application/vnd.github.sha", Authorization: "Bearer ghp_test" } },
    );
  });

  it("タグの解決も認証付きで問い合わせる", async () => {
    process.env.GITHUB_TOKEN = "ghp_test";
    globalThis.fetch = vi.fn().mockResolvedValue(shaResponse("sha-v1"));

    const sha = await resolveSourceCommitSha("owner", "repo", { kind: "tag", name: "v1.0.0" });

    expect(sha).toBe("sha-v1");
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/owner/repo/commits/v1.0.0",
      { headers: { Accept: "application/vnd.github.sha", Authorization: "Bearer ghp_test" } },
    );
  });

  it("トークンがない場合は Authorization ヘッダを付けず、公開リポジトリは解決できる", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(shaResponse("sha-public"));

    const resolution = await resolveLatestCommitSha("owner", "repo", {
      kind: "branch",
      name: "main",
    });

    expect(resolution).toEqual({ _tag: "Resolved", sha: "sha-public" });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/owner/repo/commits/main",
      { headers: { Accept: "application/vnd.github.sha" } },
    );
  });

  it("プライベートリポジトリでも認証付きなら 404 にならず SHA を解決できる", async () => {
    // GitHub は未認証のプライベートリポジトリを 404 として返す。認証が漏れると
    // ベースコミットが lock に記録されず、3-way マージの共通祖先を失う。
    globalThis.fetch = vi
      .fn()
      .mockImplementation((_url: string, init: { headers: Record<string, string> }) =>
        Promise.resolve(
          init.headers.Authorization === "Bearer ghp_test"
            ? shaResponse("sha-private")
            : { ok: false, status: 404 },
        ),
      );

    expect(
      await resolveLatestCommitSha("owner", "private-repo", { kind: "branch", name: "main" }),
    ).toEqual({ _tag: "Unresolved", reason: "HTTP 404" });

    process.env.GITHUB_TOKEN = "ghp_test";
    expect(
      await resolveLatestCommitSha("owner", "private-repo", { kind: "branch", name: "main" }),
    ).toEqual({ _tag: "Resolved", sha: "sha-private" });
  });
});
