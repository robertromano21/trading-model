import { BASE_URL, DEFAULT_MODEL } from "./models.js";
import { failure } from "./transport.js";

const supported = new Set(["gpt-6-luna", "gpt-6-sol", "gpt-5.6-luna", "gpt-5.6-terra"]);
const metrics = ["sessions", "totalReturn", "cagr", "sharpe", "sortino", "maxDrawdown", "volatility", "turnoverPerYear", "n", "rmse", "direction", "brier", "mean", "std"];
const numericMetrics = (row) => Object.fromEntries(metrics.filter((key) => Number.isFinite(row?.[key])).map((key) => [key, row[key]]));
const formulaFields = { name: { type: "string" }, expression: { type: "string" }, inputs: { type: "string" }, notes: { type: "string" } };
const resultSchema = { type: "object", additionalProperties: false, required: ["answer", "formulas"], properties: {
  answer: { type: "string" }, formulas: { type: "array", items: { type: "object", additionalProperties: false,
    required: Object.keys(formulaFields), properties: formulaFields } },
} };

// Carry only bounded aggregate results across the boundary to hosted Python.
export function interpreterEvidence(runs) {
  return runs.filter((run) => run.ok).flatMap(({ tool, method, result }) => {
    if (tool === "CALCULATOR" && Number.isFinite(result?.value)) return [{ tool, value: result.value }];
    if (["RUN_BACKTEST", "WALK_FORWARD", "DAYTRADE_BACKTEST", "STATS"].includes(tool)) {
      const summary = numericMetrics(result?.performance ?? result?.metrics ?? result?.aggregate ?? result);
      if (Object.keys(summary).length) return [{ tool, method, summary, benchmarkSPY: numericMetrics(result?.benchmarkSPY) }];
    }
    if (tool === "CALCULUS" && result?.macro?.series) return result.macro.series.map((series) => ({
      tool, series: series.symbol, observations: series.observations, horizon: series.horizon,
      scores: Object.fromEntries(Object.entries(series.score ?? {}).map(([key, score]) => [key, numericMetrics(score)])),
    }));
    if (tool === "PORTFOLIO_OPT" && result?.riskModel) {
      const { symbols, sessions, annualizedCovariance, historicalAnnualizedMeans } = result.riskModel;
      const n = symbols?.length;
      const vector = (values) => Array.isArray(values) && values.length === n && values.every(Number.isFinite);
      if (Array.isArray(symbols) && n > 1 && n <= 8 && symbols.every((s) => typeof s === "string" && /^[A-Z][A-Z0-9.-]{0,11}$/.test(s)) &&
          Array.isArray(annualizedCovariance) && annualizedCovariance.length === n && annualizedCovariance.every(vector) && vector(historicalAnnualizedMeans)) {
        return [{ tool, method, symbols, sessions, annualizedCovariance, historicalAnnualizedMeans }];
      }
    }
    if (tool === "SAVED_FORMULAS") return (result?.formulas || []).slice(0, 3).map((formula) => ({
      tool, name: formula.name, version: formula.version, status: formula.status,
      expression: formula.expression.slice(0, 1000), inputs: formula.inputs.slice(0, 300),
    }));
    return [];
  }).slice(0, 8);
}

export function createCodeInterpreter({ models, fetchImpl = globalThis.fetch }) {
  async function run(query, { modelId, timeoutMs, evidence } = {}) {
    const apiKey = models.apiKey("openai");
    if (!apiKey) throw failure("NO_OPENAI_KEY", "Hosted Code Interpreter needs an OpenAI API key.");
    const input = String(query ?? "").trim();
    if (!input || input.length > 12000) throw failure("BAD_ARGS", "Give Code Interpreter a task of 1 to 12,000 characters.");
    const selected = modelId || models.current().id;
    const model = supported.has(selected) ? selected : DEFAULT_MODEL;
    const signal = AbortSignal.timeout(timeoutMs ?? 60000);
    let response, payload;
    try {
      response = await fetchImpl(`${BASE_URL.openai().replace(/\/$/, "")}/responses`, {
        method: "POST", redirect: "error", signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, input: evidence?.length ? JSON.stringify({ question: input, localToolResults: evidence }) : input,
          store: false, reasoning: { effort: "none" },
          instructions: "Use Python to perform the requested custom calculation, prototype, or simulation. Use figures in the question and any supplied local aggregate metrics. Label synthetic assumptions explicitly. Real market backtests need actual data and are handled by a separate local engine. Show the method, print key numeric outputs, and explain what they establish. Use a fixed seed for simulations. Return a short explanation grounded in the code output. Include named formulas only when designing a reusable model or formula, or when asked to save one. Define variables, units, and validation limits. Use an empty formulas array for ordinary calculations.",
          tools: [{ type: "code_interpreter", container: { type: "auto", network_policy: { type: "disabled" } } }],
          tool_choice: "required", max_tool_calls: 4, include: ["code_interpreter_call.outputs"],
          text: { format: { type: "json_schema", name: "interpreter_analysis", strict: true, schema: resultSchema } },
        }),
      });
      payload = await response.json();
    } catch {
      throw signal.aborted ? failure("INTERPRETER_TIMEOUT", "Code Interpreter ran out of time.")
        : failure("INTERPRETER_NETWORK", "The hosted Python sandbox could not be reached or returned an unreadable response.");
    }
    if (!response.ok) {
      const code = String(payload?.error?.code || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
      throw failure("INTERPRETER_HTTP", `OpenAI Code Interpreter returned HTTP ${response.status}${code ? ` (${code})` : ""}.`);
    }
    const items = Array.isArray(payload?.output) ? payload.output : [];
    const executions = items.filter((item) => item.type === "code_interpreter_call").map((item) => ({
      status: item.status, code: item.code,
      output: (item.outputs || []).filter((line) => line.type === "logs").map((line) => line.logs).join("\n"),
    }));
    if (!executions.some((item) => item.status === "completed" && (item.code || item.output))) {
      throw failure("INTERPRETER_NO_RUN", "The hosted Python sandbox returned no completed execution.");
    }
    const text = items.filter((item) => item.type === "message" && item.role === "assistant")
      .flatMap((item) => item.content || []).filter((part) => part.type === "output_text").map((part) => part.text).join("\n\n");
    let report;
    try { report = JSON.parse(text); } catch { report = { answer: text, formulas: [] }; }
    const formulas = Array.isArray(report?.formulas) ? report.formulas.slice(0, 6) : [];
    return { model: payload.model || model, status: payload.status, answer: report?.answer || "", executions, formulas };
  }
  return { run, available: () => models.hasKey("openai") };
}
