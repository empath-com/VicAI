const { MAX_ANALYTICS_ROWS, runScopedQuery, schemaDescription, validateAndNormalizeSql } = require("./scopedAnalytics");

const systemPrompt = `Convert the question into a compact PostgreSQL analytics query.
Use SELECT or WITH followed by SELECT. Do not use semicolons, comments, quoted identifiers, or schema names.
Use only the tables and columns listed below. They already exclude preview data and reflect the caller's authorized scope.
Prefix all aliases, including CTE and result column names, with a_. Prefer aggregates and group non-aggregated columns.
Available functions: count, sum, min, max, avg, round, abs, coalesce, nullif, date_trunc, date_part, lower, upper,
row_number, rank, dense_rank, lag, lead, greatest, least.

${schemaDescription}

Return only JSON in this format:
{"sql":"SELECT ...","chartType":"bar|line|pie|table","title":"short chart title","xColumn":"result column","yColumn":"numeric result column","insight":"what the query measures"}`;

async function generatePlan(question) {
  // The Lambda Node runtime supplies both SDK clients. Load on demand, not on unrelated admin requests.
  const { SSMClient, GetParameterCommand } = require("@aws-sdk/client-ssm");
  const { BedrockRuntimeClient, ConverseCommand } = require("@aws-sdk/client-bedrock-runtime");
  const { Parameter } = await new SSMClient({}).send(new GetParameterCommand({ Name: process.env.BEDROCK_LLM_PARAM }));
  if (!Parameter?.Value) throw new Error("Default text model is not configured");
  const result = await new BedrockRuntimeClient({ region: process.env.ANALYTICS_BEDROCK_REGION }).send(new ConverseCommand({
    modelId: Parameter.Value,
    system: [{ text: systemPrompt }],
    messages: [{ role: "user", content: [{ text: question }] }],
    inferenceConfig: { maxTokens: 1024, temperature: 0.1 },
  }));
  const output = result.output?.message?.content?.map(({ text }) => text ?? "").join("").trim() ?? "";
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(output);
  return JSON.parse(fenced ? fenced[1] : output);
}

function chartLabel(value) {
  return String(value ?? "(null)").replace(/[^a-z0-9 ._()-]/gi, " ").trim().slice(0, 100);
}

function buildChart(plan, rows, columns) {
  const type = ["bar", "line", "pie", "table"].includes(plan.chartType) ? plan.chartType : "bar";
  const title = typeof plan.title === "string" && plan.title ? plan.title : "AI Analytics";
  const numeric = columns.filter((column) => {
    const values = rows.map((row) => row[column]).filter((value) => value != null);
    return values.length && values.every((value) =>
      (typeof value === "number" || (typeof value === "string" && value.trim())) && Number.isFinite(Number(value)));
  });
  const xColumn = columns.includes(plan.xColumn) ? plan.xColumn
    : columns.find((column) => !numeric.includes(column)) ?? columns[0] ?? null;
  const yColumn = numeric.includes(plan.yColumn) ? plan.yColumn : numeric[0] ?? null;
  let mermaid = "";
  if (type !== "table" && xColumn && yColumn) {
    const samples = rows.slice(0, 20);
    const labels = samples.map((row) => `"${chartLabel(row[xColumn])}"`);
    const values = samples.map((row) => Number(row[yColumn]) || 0);
    mermaid = type === "pie"
      ? [`pie title ${chartLabel(title)}`, ...labels.map((label, i) => `  ${label} : ${values[i]}`)].join("\n")
      : ["xychart-beta", `  title "${chartLabel(title)}"`, `  x-axis [${labels.join(", ")}]`,
        `  ${type} [${values.join(", ")}]`].join("\n");
  }
  return { type, title, xColumn, yColumn, mermaid };
}

async function handleAiAnalyticsQuery(sql, organizationId, question) {
  const plan = await generatePlan(question);
  const validatedSql = validateAndNormalizeSql(plan?.sql);
  const rows = (await runScopedQuery(sql, organizationId, validatedSql)).slice(0, MAX_ANALYTICS_ROWS);
  const columns = rows.length ? Object.keys(rows[0]) : [];
  return {
    sql: validatedSql,
    summary: typeof plan.insight === "string" ? plan.insight : "",
    columns,
    rows,
    chart: buildChart(plan, rows, columns),
  };
}

module.exports = { handleAiAnalyticsQuery };
