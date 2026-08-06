import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { promisify } from "node:util";
import {
  applyStagedChanges,
  assertNoWindowsPathCollisions,
  buildChangelogEntry,
  buildComparePlan,
  buildNavigation,
  createConcurrencyLimiter,
  createSyncRuntime,
  createSyncTelemetry,
  mergeIncrementalTranslation,
  parseBoundedInteger,
  requestWithRetry,
  runCommand,
  runConcurrentTasks,
  runSync,
  snapshotSyncTelemetry,
  splitMarkdownSections,
  translateMarkdown,
  validateRelativePath,
  validateTranslatedStructure,
} from "../scripts/sync-upstream.mjs";

const sha = (character) => character.repeat(40);
const execFileAsync = promisify(execFile);

/** 构造完整且可接受的 ahead 比较响应。 */
function comparison(base, files) {
  return { status: "ahead", merge_base_commit: { sha: base }, files };
}

test("Compare 计划只保留文档范围，并在只有无关变化时推进检查点", () => {
  const baseSha = sha("a");
  const targetSha = sha("b");
  const checkpoint = buildComparePlan({
    baseSha,
    targetSha,
    currentVersion: "1.0.0",
    targetVersion: "1.0.0",
    compare: comparison(baseSha, [{ filename: "packages/ui/src/index.ts", status: "modified" }]),
  });
  assert.equal(checkpoint.checkpointOnly, true);
  assert.equal(checkpoint.hasRelevantChanges, false);

  const plan = buildComparePlan({
    baseSha,
    targetSha,
    currentVersion: "1.0.0",
    targetVersion: "1.1.0",
    compare: comparison(baseSha, [
      { filename: "packages/ui/src/index.ts", status: "modified" },
      { filename: "packages/coding-agent/package.json", status: "modified" },
      { filename: "packages/coding-agent/docs/docs.json", status: "modified" },
      { filename: "packages/coding-agent/docs/models.md", status: "modified" },
      { filename: "packages/coding-agent/docs/images/new.png", previous_filename: "packages/coding-agent/docs/images/old.png", status: "renamed" },
    ]),
  });
  assert.equal(plan.packageChanged, true);
  assert.equal(plan.navigationChanged, true);
  assert.equal(plan.versionChanged, true);
  assert.deepEqual(plan.docs, [{ status: "modified", oldPath: "models.md", newPath: "models.md" }]);
  assert.deepEqual(plan.images, [{ status: "renamed", oldPath: "old.png", newPath: "new.png" }]);
});

test("Compare 计划拒绝不完整、分叉、未知状态和 300 文件上限", () => {
  const baseSha = sha("a");
  const common = { baseSha, targetSha: sha("b"), currentVersion: "1", targetVersion: "1" };
  assert.throws(() => buildComparePlan({ ...common, compare: { status: "diverged", files: [] } }), /只接受/);
  assert.throws(() => buildComparePlan({ ...common, compare: { status: "ahead", merge_base_commit: { sha: sha("c") }, files: [] } }), /合并基线/);
  assert.throws(() => buildComparePlan({ ...common, compare: comparison(baseSha, [{ filename: "packages/coding-agent/docs/models.md", status: "copied" }]) }), /不支持的文件状态/);
  const files = Array.from({ length: 300 }, (_, index) => ({ filename: `unrelated/${index}.txt`, status: "modified" }));
  assert.throws(() => buildComparePlan({ ...common, compare: comparison(baseSha, files) }), /300 文件上限/);
});

test("章节切分忽略代码块内标题并保留前言", () => {
  const markdown = "前言\n\n# Title\n\n```md\n## not a heading\n```\n\n## Real\nBody.\n";
  const sections = splitMarkdownSections(markdown, "fixture.md");
  assert.deepEqual(sections.map((section) => [section.level, section.title]), [[0, ""], [1, "Title"], [2, "Real"]]);
  assert.equal(sections[0].raw, "前言\n\n");
});

test("单章节变化只调用一次翻译器，其他中文章节逐字复用", async () => {
  const oldSource = "# Guide\nIntro.\n\n## Stable\nKeep this.\n\n## Changed\nOld text.\n";
  const newSource = "# Guide\nIntro.\n\n## Stable\nKeep this.\n\n## Changed\nNew text.\n";
  const oldTranslation = "# 指南\n介绍。\n\n## 稳定\n保持这段。\n\n## 已修改\n旧内容。\n";
  const calls = [];
  const result = await mergeIncrementalTranslation({
    oldSource,
    newSource,
    oldTranslation,
    file: "guide.md",
    translateSection: async (markdown, file, section) => {
      calls.push({ markdown, file, section });
      return "## 已修改\n新内容。\n";
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].section, "Changed");
  assert.equal(result.translatedSections, 1);
  assert.equal(result.reusedSections, 3);
  assert.ok(result.markdown.startsWith("# 指南\n介绍。\n\n## 稳定\n保持这段。\n\n"));
  assert.match(result.markdown, /## 已修改\n新内容。/);
});

test("未修改章节移动时复用既有中文且不调用模型", async () => {
  const oldSource = "# Guide\nIntro.\n\n## One\nFirst.\n\n## Two\nSecond.\n";
  const newSource = "# Guide\nIntro.\n\n## Two\nSecond.\n\n## One\nFirst.\n";
  const oldTranslation = "# 指南\n介绍。\n\n## 一\n第一段。\n\n## 二\n第二段。\n";
  const result = await mergeIncrementalTranslation({
    oldSource,
    newSource,
    oldTranslation,
    file: "move.md",
    translateSection: async () => { throw new Error("不应调用翻译器"); },
  });
  assert.equal(result.translatedSections, 0);
  assert.ok(result.markdown.indexOf("## 二") < result.markdown.indexOf("## 一"));
});

test("不确定章节映射和中英文标题层级不一致时失败关闭", async () => {
  const duplicateSource = "# Dup\nIntro.\n\n## Same\nText.\n\n## Same\nText.\n\n## End\nDone.\n";
  const duplicateTranslation = "# 重复\n介绍。\n\n## 相同\n译文甲。\n\n## 相同\n译文乙。\n\n## 结束\n完成。\n";
  await assert.rejects(mergeIncrementalTranslation({
    oldSource: duplicateSource,
    newSource: duplicateSource.replace("Done.", "Finished."),
    oldTranslation: duplicateTranslation,
    file: "duplicate.md",
    translateSection: async () => "## 结束\n已完成。\n",
  }), /重复章节/);

  await assert.rejects(mergeIncrementalTranslation({
    oldSource: "# A\nIntro.\n\n## B\nOld.\n",
    newSource: "# A\nIntro.\n\n## B\nNew.\n",
    oldTranslation: "# 甲\n介绍。\n\n### 乙\n旧。\n",
    file: "levels.md",
    translateSection: async () => "## 乙\n新。\n",
  }), /标题层级不一致|语义结构变化/);
});

test("结构校验保留链接、代码、列表、表格与 HTML 属性", () => {
  const source = "# Guide\n\n[Docs](https://example.com)\n\n- One\n- Two\n\n| A | B |\n|---|:--:|\n| 1 | 2 |\n\n<span data-id=\"x\">Text</span>\n\n```ts\nconst value = 1;\n```\n";
  const translated = "# 指南\n\n[文档](https://example.com)\n\n- 一\n- 二\n\n| 甲 | 乙 |\n|---|:--:|\n| 1 | 2 |\n\n<span data-id=\"x\">文字</span>\n\n```ts\nconst value = 1;\n```\n";
  assert.equal(validateTranslatedStructure(source, translated, "structure.md"), true);
  assert.throws(() => validateTranslatedStructure(source, translated.replace("https://example.com", "https://invalid.example"), "link.md"), /语义结构变化/);
  assert.throws(() => validateTranslatedStructure(source, translated.replace("data-id=\"x\"", "data-id=\"y\""), "html.md"), /语义结构变化/);
  assert.throws(() => validateTranslatedStructure(source, translated.replace("const value = 1;", "const value = 2;"), "code.md"), /语义结构变化/);
});

test("纯代码章节不强制出现中文，不支持的标题语法会明确失败", () => {
  const codeOnly = "# API\n\n```ts\nconst value = 1;\n```\n";
  assert.equal(validateTranslatedStructure(codeOnly, codeOnly, "api.md"), true);
  assert.throws(() => splitMarkdownSections("Title\n=====\n", "setext.md"), /Setext|缺少一级标题/);
  assert.throws(() => splitMarkdownSections("# Top\n\n##### Deep\n", "deep.md"), /五\/六级标题/);
});

test("导航只翻译新增或英文标题变化的字符串", async () => {
  const oldConfig = { navigation: [{ title: "Start here", items: [{ title: "Overview", path: "index.md" }, { title: "Quickstart", path: "quickstart.md" }] }] };
  const oldNavigation = [{ title: "从这里开始", items: [{ title: "概览", path: "index.md" }, { title: "快速开始", path: "quickstart.md" }] }, { title: "项目", items: [{ title: "中文文档变更日志", path: "changelog" }] }];
  const newConfig = { navigation: [{ title: "Start here", items: [{ title: "Introduction", path: "index.md" }, { title: "Quickstart", path: "quickstart.md" }, { title: "Models", path: "models.md" }] }] };
  const calls = [];
  const labels = { Introduction: "介绍", Models: "模型" };
  const navigation = await buildNavigation({
    oldConfig,
    newConfig,
    oldNavigation,
    translateLabel: async (label) => { calls.push(label); return labels[label]; },
  });
  assert.deepEqual(calls, ["Introduction", "Models"]);
  assert.deepEqual(navigation[0].items, [{ title: "介绍", path: "index.md" }, { title: "快速开始", path: "quickstart.md" }, { title: "模型", path: "models.md" }]);
  assert.equal(navigation.at(-1).items[0].path, "changelog");
});

test("导航结构校验在任何标题翻译启动前完成", async () => {
  let translationCalls = 0;
  await assert.rejects(buildNavigation({
    oldConfig: { navigation: [{ title: "Start", items: [{ title: "Home", path: "index.md" }] }] },
    oldNavigation: [{ title: "开始", items: [{ title: "首页", path: "index.md" }] }],
    newConfig: { navigation: [{ title: "New group", items: [{ title: "Bad", path: "nested/bad.md" }] }] },
    translateLabel: async () => {
      translationCalls += 1;
      throw new Error("不应启动的标题翻译");
    },
  }), /无效文档项/u);
  assert.equal(translationCalls, 0);
});

test("变更日志包含提交范围，并用旧导航标题记录删除页", () => {
  const plan = {
    baseSha: sha("a"), targetSha: sha("b"), currentVersion: "1.0.0", targetVersion: "1.1.0",
    versionChanged: true, packageChanged: true, navigationChanged: false,
    docs: [{ status: "removed", oldPath: "old.md", newPath: null }], images: [],
  };
  const oldNavigation = [{ title: "文档", items: [{ title: "旧页面", path: "old.md" }] }];
  const entry = buildChangelogEntry({ plan, oldNavigation, newNavigation: oldNavigation, docResults: [], date: "2026-07-17" });
  assert.equal(entry.commit, sha("b"));
  assert.match(entry.summary, /1\.0\.0.*1\.1\.0.*aaaaaaa.*bbbbbbb/);
  assert.deepEqual(entry.removed, ["移除《旧页面》"]);
});

test("Windows 路径安全检查拒绝穿越、保留名和大小写冲突", () => {
  assert.equal(validateRelativePath("nested/image.png"), "nested/image.png");
  assert.throws(() => validateRelativePath("../escape.png"), /不安全/);
  assert.throws(() => validateRelativePath("CON.png"), /保留名称/);
  assert.throws(() => assertNoWindowsPathCollisions(["A.png", "a.png"]), /冲突/);
});

test("已计算的文件变化在 JSON 基线之前按顺序应用", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-doc-sync-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const removed = join(directory, "removed.txt");
  const written = join(directory, "nested", "written.txt");
  const state = join(directory, "source.json");
  await writeFile(removed, "old", "utf8");
  await applyStagedChanges({
    writes: [{ path: written, content: "new", encoding: "utf8" }],
    deletes: [removed],
    jsonWrites: [{ path: state, value: { commit: sha("c") } }],
  });
  assert.equal(await readFile(written, "utf8"), "new");
  await assert.rejects(readFile(removed, "utf8"), /ENOENT/);
  assert.deepEqual(JSON.parse(await readFile(state, "utf8")), { commit: sha("c") });
});

/** 构造无需网络的最小 Fetch Response。 */
function mockResponse(body, { status = 200, headers = {} } = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const normalizedHeaders = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), String(value)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => normalizedHeaders.get(name.toLowerCase()) ?? null },
    json: async () => typeof body === "string" ? JSON.parse(body) : body,
    text: async () => text,
    arrayBuffer: async () => Buffer.from(text),
  };
}

test("有界执行器遵守全局并发上限，运行时默认模型 2、raw 6", async () => {
  const limiter = createConcurrencyLimiter(2);
  let active = 0;
  let maximum = 0;
  await Promise.all(Array.from({ length: 8 }, (_, index) => limiter(async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 3));
    active -= 1;
    return index;
  })));
  assert.equal(maximum, 2);
  assert.equal(limiter.activeCount, 0);
  assert.equal(limiter.pendingCount, 0);

  const runtime = createSyncRuntime({ env: {}, fetchImpl: async () => mockResponse({}) });
  assert.equal(runtime.modelLimiter.concurrency, 2);
  assert.equal(runtime.rawLimiter.concurrency, 6);
  assert.equal(runtime.totalTimeoutMs, 900_000);
  assert.equal(runtime.commandTimeoutMs, 300_000);
  runtime.dispose();
  assert.equal(parseBoundedInteger("4", 2, { min: 1, max: 8 }), 4);
  assert.throws(() => parseBoundedInteger("99", 2, { name: "并发", min: 1, max: 8 }), /1 到 8/);
});

test("HTTP 仅对瞬时网络错误、5xx 和 429 做有限指数退避，并记录请求计数", async () => {
  const telemetry = createSyncTelemetry();
  const delays = [];
  const responses = [
    new TypeError("temporary socket failure"),
    mockResponse("server busy", { status: 503 }),
    mockResponse("rate limited", { status: 429, headers: { "retry-after": "0" } }),
    mockResponse({ ok: true }),
  ];
  let calls = 0;
  const result = await requestWithRetry("https://example.invalid/data", {}, {
    category: "github-api",
    telemetry,
    timeoutMs: 100,
    maxRetries: 3,
    baseDelayMs: 5,
    maxDelayMs: 50,
    sleep: async (delay) => { delays.push(delay); },
    fetchImpl: async (_url, init) => {
      assert.ok(init.signal instanceof AbortSignal);
      const value = responses[calls++];
      if (value instanceof Error) throw value;
      return value;
    },
    parseResponse: (response) => response.json(),
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 4);
  assert.deepEqual(delays, [5, 10, 0]);
  assert.deepEqual(snapshotSyncTelemetry(telemetry).requests["github-api"], {
    attempts: 4,
    succeeded: 1,
    failed: 3,
    retries: 3,
    timeouts: 0,
    rateLimited: 1,
    serverErrors: 1,
  });

  let badRequestCalls = 0;
  await assert.rejects(requestWithRetry("https://example.invalid/bad", {}, {
    timeoutMs: 100,
    maxRetries: 3,
    baseDelayMs: 0,
    maxDelayMs: 0,
    fetchImpl: async () => {
      badRequestCalls += 1;
      return mockResponse("bad request", { status: 400 });
    },
  }), /400/);
  assert.equal(badRequestCalls, 1);
});

test("HTTP 超时会中止单次尝试并按上限重试", async () => {
  const telemetry = createSyncTelemetry();
  let calls = 0;
  await assert.rejects(requestWithRetry("https://example.invalid/slow", {}, {
    category: "raw",
    telemetry,
    timeoutMs: 5,
    maxRetries: 1,
    baseDelayMs: 0,
    maxDelayMs: 0,
    sleep: async () => {},
    fetchImpl: async (_url, init) => {
      calls += 1;
      return new Promise((_resolve, rejectPromise) => {
        init.signal.addEventListener("abort", () => rejectPromise(init.signal.reason), { once: true });
      });
    },
  }), /超时/);
  assert.equal(calls, 2);
  const counts = snapshotSyncTelemetry(telemetry).requests.raw;
  assert.equal(counts.attempts, 2);
  assert.equal(counts.retries, 1);
  assert.equal(counts.timeouts, 2);
});

test("超长 Markdown 只重试校验失败的分片，已成功分片不重做", async () => {
  const source = "# First\nAlpha prose.\n\n## Second\nBeta prose.\n\n## Third\nGamma prose.\n";
  const calls = [0, 0, 0];
  const translated = await translateMarkdown(source, "chunks.md", "", {
    partLimit: 25,
    complete: async (_prompt, metadata) => {
      calls[metadata.index] += 1;
      if (metadata.index === 1 && metadata.attempt === 1) return "这一分片破坏了 Markdown 结构。";
      return metadata.part
        .replace("# First", "# 第一")
        .replace("Alpha prose.", "甲段。")
        .replace("## Second", "## 第二")
        .replace("Beta prose.", "乙段。")
        .replace("## Third", "## 第三")
        .replace("Gamma prose.", "丙段。");
    },
  });
  assert.deepEqual(calls, [1, 2, 1]);
  assert.match(translated, /# 第一/);
  assert.match(translated, /## 第二/);
  assert.match(translated, /## 第三/);
  assert.equal(validateTranslatedStructure(source, translated, "chunks.md"), true);
});

test("模型首次拒绝时只重试当前分片", async () => {
  let calls = 0;
  const translated = await translateMarkdown("# Retry\nRetry prose.\n", "retry.md", "", {
    complete: async () => {
      calls += 1;
      if (calls === 1) throw new Error("模型返回空内容");
      return "# 重试\n重试正文。\n";
    },
  });
  assert.equal(calls, 2);
  assert.match(translated, /# 重试/u);
});

test("生产模型请求 wiring 确实遵守全局并发 2", async (t) => {
  let active = 0;
  let maximum = 0;
  const runtime = createSyncRuntime({
    env: {},
    modelConcurrency: 2,
    fetchImpl: async (_url, init) => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
      active -= 1;
      const prompt = JSON.parse(init.body).messages[0].content;
      const sourcePart = prompt.slice(prompt.indexOf("\n\n") + 2);
      const output = sourcePart
        .replace("# One", "# 一")
        .replace("Alpha prose.", "甲段。")
        .replace("## Two", "## 二")
        .replace("Beta prose.", "乙段。")
        .replace("## Three", "## 三")
        .replace("Gamma prose.", "丙段。");
      return mockResponse({ choices: [{ message: { content: output } }] });
    },
  });
  t.after(() => runtime.dispose());
  const source = "# One\nAlpha prose.\n\n## Two\nBeta prose.\n\n## Three\nGamma prose.\n";
  const translated = await translateMarkdown(source, "model-limit.md", "", {
    partLimit: 24,
    completionOptions: { token: "test-token", model: "test-model", runtime },
  });
  assert.equal(maximum, 2);
  assert.equal(validateTranslatedStructure(source, translated, "model-limit.md"), true);
});

test("总时限会取消进行中和排队任务并清空限流器", async (t) => {
  const runtime = createSyncRuntime({ env: {}, totalTimeoutMs: 20, rawConcurrency: 1 });
  t.after(() => runtime.dispose());
  const waitForAbort = () => runtime.rawLimiter(() => new Promise((_resolve, rejectPromise) => {
    if (runtime.signal.aborted) rejectPromise(runtime.signal.reason);
    else runtime.signal.addEventListener("abort", () => rejectPromise(runtime.signal.reason), { once: true });
  }));
  await assert.rejects(runConcurrentTasks([waitForAbort(), waitForAbort(), waitForAbort()], runtime), /总时限/u);
  assert.equal(runtime.rawLimiter.activeCount, 0);
  assert.equal(runtime.rawLimiter.pendingCount, 0);
});

test("验收命令超时会终止整棵进程树，不留下继续写文件的孙进程", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-doc-process-tree-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const marker = join(directory, "orphaned.txt");
  const grandchild = `import { writeFile } from "node:fs/promises"; setTimeout(() => writeFile(${JSON.stringify(marker)}, "orphaned"), 400);`;
  const parent = `import { spawn } from "node:child_process"; spawn(${JSON.stringify(process.execPath)}, ["--input-type=module", "-e", ${JSON.stringify(grandchild)}], { stdio: "ignore" }); setInterval(() => {}, 1000);`;
  await assert.rejects(runCommand(process.execPath, ["--input-type=module", "-e", parent], process.cwd(), { timeoutMs: 30 }), /命令超时/u);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  await assert.rejects(access(marker), /ENOENT/u);
});

test("验收包装进程非零退出时也会清理仍在运行的孙进程", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-doc-failed-process-tree-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const marker = join(directory, "orphaned.txt");
  const grandchild = `import { writeFile } from "node:fs/promises"; setTimeout(() => writeFile(${JSON.stringify(marker)}, "orphaned"), 400);`;
  const parent = `import { spawn } from "node:child_process"; spawn(${JSON.stringify(process.execPath)}, ["--input-type=module", "-e", ${JSON.stringify(grandchild)}], { stdio: "ignore" }); process.exit(1);`;
  await assert.rejects(runCommand(process.execPath, ["--input-type=module", "-e", parent], process.cwd(), { timeoutMs: 2_000 }), /命令失败/u);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  await assert.rejects(access(marker), /ENOENT/u);
});

test("独立 CLI 会等待命令超时清理并进入 catch，而不是以未完成 await 退出", async () => {
  const moduleUrl = new URL("../scripts/sync-upstream.mjs", import.meta.url).href;
  const code = `import { runCommand } from ${JSON.stringify(moduleUrl)}; try { await runCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], process.cwd(), { timeoutMs: 30 }); } catch (error) { console.log("caught:" + error.name); }`;
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", code], { cwd: process.cwd() });
  assert.match(stdout, /caught:TimeoutError/u);
});

test("独立 CLI 会被共享总时限唤醒并收敛", async () => {
  const moduleUrl = new URL("../scripts/sync-upstream.mjs", import.meta.url).href;
  const code = `import { createSyncRuntime, runConcurrentTasks } from ${JSON.stringify(moduleUrl)}; const runtime = createSyncRuntime({ env: {}, totalTimeoutMs: 30 }); try { await runConcurrentTasks([new Promise((_resolve, reject) => runtime.signal.addEventListener("abort", () => reject(runtime.signal.reason), { once: true }))], runtime); } catch (error) { console.log("caught:" + error.name); } finally { runtime.dispose(); }`;
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", code], { cwd: process.cwd() });
  assert.match(stdout, /caught:TimeoutError/u);
});

test("非法运行时配置会在创建 timer 前快速失败，不留下保活句柄", async () => {
  const moduleUrl = new URL("../scripts/sync-upstream.mjs", import.meta.url).href;
  const code = `import { createSyncRuntime } from ${JSON.stringify(moduleUrl)}; try { createSyncRuntime({ env: { SYNC_RAW_CONCURRENCY: "invalid" } }); } catch (error) { console.log("caught:" + error.message); }`;
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", code], { cwd: process.cwd(), timeout: 2_000 });
  assert.match(stdout, /caught:SYNC_RAW_CONCURRENCY/u);
});

test("无变化 fast path 只调用快检并禁止发布", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-doc-fast-path-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const baseSha = sha("a");
  await mkdir(join(directory, "content"), { recursive: true });
  await writeFile(join(directory, "content", "source.json"), `${JSON.stringify({ commit: baseSha, version: "1.0.0" })}\n`, "utf8");
  const runtime = createSyncRuntime({
    env: {},
    fetchImpl: async (url) => url.includes("/commits/")
      ? mockResponse({ sha: baseSha })
      : mockResponse(JSON.stringify({ version: "1.0.0" })),
  });
  let quickChecks = 0;
  const result = await runSync(["--target", baseSha], {
    root: directory,
    runtime,
    verifyUnchanged: async () => { quickChecks += 1; },
    verify: async () => { throw new Error("无变化不应执行完整验收"); },
  });
  assert.equal(quickChecks, 1);
  assert.equal(result.outcome, "unchanged");
  assert.equal(result.wrote, false);
  assert.equal(result.requiresPublish, false);
});

test("只有无关代码变化返回 checkpoint 并保留事务验收", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-doc-checkpoint-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const baseSha = sha("a");
  const targetSha = sha("b");
  await mkdir(join(directory, "content"), { recursive: true });
  await writeFile(join(directory, "content", "source.json"), `${JSON.stringify({ commit: baseSha, version: "1.0.0", syncedAt: "2026-01-01" })}\n`, "utf8");
  const runtime = createSyncRuntime({
    env: {},
    fetchImpl: async (url) => {
      if (url.includes("/commits/")) return mockResponse({ sha: targetSha });
      if (url.includes("/compare/")) return mockResponse(comparison(baseSha, [{ filename: "packages/ui/src/index.ts", status: "modified" }]));
      return mockResponse(JSON.stringify({ version: "1.0.0" }));
    },
  });
  let fullChecks = 0;
  const result = await runSync(["--target", targetSha], {
    root: directory,
    runtime,
    now: new Date("2026-08-03T00:00:00Z"),
    verify: async () => { fullChecks += 1; },
    verifyUnchanged: async () => { throw new Error("checkpoint 不应走快检"); },
  });
  assert.equal(fullChecks, 1);
  assert.equal(result.outcome, "checkpoint");
  assert.equal(result.requiresPublish, true);
  assert.equal(result.wrote, true);
  assert.equal(JSON.parse(await readFile(join(directory, "content", "source.json"), "utf8")).commit, targetSha);
});
