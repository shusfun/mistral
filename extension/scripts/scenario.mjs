import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";

export function execute(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options, windowsHide: true });
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", (error) => resolve({ code: 1, output: error.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

export async function runScenario(steps, run = execute, now = Date.now) {
  const results = [];
  for (const step of steps) {
    const start = now();
    const result = await run(step.command, step.args);
    results.push({ name: step.name, ...result, durationMs: now() - start });
  }
  return { passed: results.every((r) => r.code === 0), steps: results };
}

export function reportMarkdown(report) {
  return (
    [
      `# ${report.runId}`,
      `Result: ${report.passed ? "passed" : "failed"}`,
      ...report.steps.map(
        (s) => `- ${s.name}: exit ${s.code}, ${s.durationMs} ms`,
      ),
      `SCENARIO_END ${report.runId}`,
    ].join("\n") + "\n"
  );
}

async function runMockManagerSmoke() {
  const runId = `local-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const server = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "mistral",
          version: "0.2.0",
          extension_version: "0.2.0-smoke",
          instance: "smoke",
        }),
      );
      return;
    }
    if (req.url === "/api/v1/translate/lookup" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          translations: ["缓存命中段", null],
          sources: ["local-cache", "miss"],
          hits: 1,
          runtime_state: "loading",
        }),
      );
      return;
    }
    if (req.url === "/api/v1/translate/stream" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(
        JSON.stringify({
          type: "segment",
          index: 1,
          translation: "流式返回段",
          channel: "local",
        }) + "\n",
      );
      res.end(JSON.stringify({ type: "done", completed: 1, failed: 0 }) + "\n");
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const h = await (await fetch(`${base}/healthz`)).json();
    if (!h.ok || h.service !== "mistral") throw new Error("healthz failed");
    const lk = await (
      await fetch(`${base}/api/v1/translate/lookup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: [
            {
              source: "A",
              source_lang: "en",
              target_lang: "zh-CN",
              domain: "https://example.com",
            },
            {
              source: "B",
              source_lang: "en",
              target_lang: "zh-CN",
              domain: "https://example.com",
            },
          ],
        }),
      })
    ).json();
    if (lk.hits !== 1) throw new Error("lookup hits mismatch");
    const stText = await (
      await fetch(`${base}/api/v1/translate/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          segments: [{ index: 1, source: "B", priority: 0 }],
          source_lang: "en",
          target_lang: "zh-CN",
          domain: "https://example.com",
        }),
      })
    ).text();
    if (!stText.includes("流式返回段")) throw new Error("stream segment missing");
    console.log(`SCENARIO_END ${runId} passed`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

async function main() {
  const [arg1, workflowRun] = process.argv.slice(2);
  if (!arg1 || arg1 === "--mock") {
    await runMockManagerSmoke();
    return;
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(arg1) || !/^\d+$/.test(workflowRun || "")) {
    throw new Error(
      "Usage: node scripts/scenario.mjs [--mock | owner/repo workflow-run-id]",
    );
  }
  const runId = `${Date.now()}-${randomUUID()}`;
  const dir = path.resolve(import.meta.dirname, "../.runs", runId);
  await fs.mkdir(dir, { recursive: true });
  const snapshot = [
    "run",
    "view",
    workflowRun,
    "--repo",
    arg1,
    "--json",
    "status,conclusion,headSha,url,jobs",
  ];
  const result = await runScenario([
    { name: "before", command: "gh", args: snapshot },
    {
      name: "workflow",
      command: "gh",
      args: [
        "run",
        "watch",
        workflowRun,
        "--repo",
        arg1,
        "--exit-status",
        "--interval",
        "30",
      ],
    },
    { name: "after", command: "gh", args: snapshot },
  ]);
  const report = { runId, repo: arg1, workflowRun, ...result };
  await fs.writeFile(
    path.join(dir, "result.json"),
    JSON.stringify(report, null, 2),
  );
  await fs.writeFile(path.join(dir, "report.md"), reportMarkdown(report));
  console.log(
    `SCENARIO_END ${runId} ${report.passed ? "passed" : "failed"} ${dir}`,
  );
  if (!report.passed) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  await main();
}
