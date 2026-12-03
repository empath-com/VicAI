const MAX_ANALYTICS_ROWS = 200;

// These projections are both the model's schema and the only data exposed to its SQL.
const relations = {
  users: ["user_id", "last_sign_in", "time_account_created"],
  simulation_groups: ["simulation_group_id", "group_name", "analytics_enabled", "empathy_enabled"],
  enrollments: ["enrollment_id", "user_id", "simulation_group_id", "enrollment_type",
    "group_completion_percentage", "time_enrolled"],
  personas: ["persona_id", "simulation_group_id", "persona_name", "interaction_mode"],
  student_interactions: ["student_interaction_id", "persona_id", "enrollment_id",
    "persona_score", "last_accessed", "is_completed"],
  chats: ["chat_id", "student_interaction_id", "status", "started_at", "ended_at",
    "active_duration_seconds", "completion_reason"],
  messages: ["message_id", "chat_id", "sent_at", "sender_type"],
  conversation_analytics_snapshots: ["chat_id", "rubric_version", "evaluated_at",
    "dialogue_turn_count", "message_span_seconds", "active_duration_seconds",
    "communication_score", "objective_achieved"],
  conversation_metric_counts: ["chat_id", "metric_key", "metric_count"],
  conversation_recommendation_topics: ["chat_id", "topic_key"],
};

const columns = new Set(Object.values(relations).flat());
const keywords = new Set(`
  select with as distinct all from where and or not is null true false between in like ilike exists
  join inner left right full outer cross on using case when then else end
  group by having order asc desc nulls first last limit offset union intersect except
  filter over partition rows range unbounded preceding following current row
  current_date current_timestamp interval date timestamp timestamptz integer int bigint numeric
  real double precision text boolean
`.trim().split(/\s+/));
const functions = new Set(`
  count sum min max avg round abs coalesce nullif date_trunc date_part lower upper
  row_number rank dense_rank lag lead greatest least
`.trim().split(/\s+/));
const forbidden = /\b(insert|update|delete|drop|alter|truncate|create|grant|revoke|call|copy|merge|vacuum|analyze|into)\b/i;
const schemaDescription = Object.entries(relations).map(([name, cols]) => `${name} (${cols.join(", ")})`).join("\n");

function validateAndNormalizeSql(input) {
  if (typeof input !== "string" || input.length > 12000 || !/^\s*(select|with)\b/i.test(input)) {
    throw new Error("Only SELECT or WITH queries are allowed");
  }
  if (/;|--|\/\*|\*\/|\\|\0/.test(input)) throw new Error("SQL separators and comments are not allowed");

  const lexer = /\s+|'(?:[^']|'')*'|\d+(?:\.\d+)?|[a-z_][a-z_0-9]*|::|<=|>=|<>|!=|[(),.=<>+*/%-]/iy;
  const tokens = [];
  let depth = 0;
  while (lexer.lastIndex < input.length) {
    const match = lexer.exec(input);
    if (!match) throw new Error("Unsupported SQL syntax");
    const value = match[0];
    if (/^\s/.test(value)) continue;
    if (value === "(") depth++;
    if (value === ")" && --depth < 0) throw new Error("Unbalanced SQL parentheses");
    tokens.push(/^[a-z_]/i.test(value) ? value.toLowerCase() : value);
  }
  if (depth !== 0) throw new Error("Unbalanced SQL parentheses");

  return tokens.map((token, i) => {
    const alias = /^a_[a-z0-9_]{1,48}$/.test(token);
    const relation = Object.hasOwn(relations, token);
    const column = columns.has(token);
    if (token === "." && (tokens[i - 2] === "." ||
        !(Object.hasOwn(relations, tokens[i - 1]) || /^a_/.test(tokens[i - 1])) ||
        !(columns.has(tokens[i + 1]) || /^a_/.test(tokens[i + 1]) || tokens[i + 1] === "*"))) {
      throw new Error("Only table or alias column qualification is allowed");
    }
    if (!/^[a-z_]/i.test(token)) return token;
    if (forbidden.test(token)) throw new Error("Query contains forbidden SQL keywords");
    if (alias || relation || column) {
      if (tokens[i + 1] === "(") throw new Error("Unsupported SQL function");
      // Force qualification to be a composite-row expression, never a schema-qualified relation.
      return tokens[i + 1] === "." ? `("${token}")` : `"${token}"`;
    }
    if (keywords.has(token) || (functions.has(token) && tokens[i - 1] !== ".")) return token;
    throw new Error("Query uses a name outside the analytics schema");
  }).join(" ");
}

async function runScopedQuery(sql, organizationId, validatedSql) {
  return sql.begin("read only", async (tx) => {
    await tx`SET LOCAL statement_timeout = '3000ms'`;
    await tx`SET LOCAL search_path = pg_catalog, pg_temp`;
    await tx`SET LOCAL standard_conforming_strings = on`;
    const select = (name, alias) => tx.unsafe(relations[name].map((column) => `${alias}.${column}`).join(", "));
    // Raw SQL can see only these projected CTEs; base relations are all explicitly
    // qualified in trusted SQL and unavailable through the model's search path.
    return tx`
      WITH simulation_groups AS (
        SELECT ${select("simulation_groups", "sg")}
        FROM public.simulation_groups sg WHERE sg.organization_id = ${organizationId}
      ), enrollments AS (
        SELECT ${select("enrollments", "e")}
        FROM public.enrollments e JOIN simulation_groups sg USING (simulation_group_id)
        JOIN public.users u USING (user_id)
        WHERE u.organization_id = ${organizationId} AND e.enrollment_type <> 'preview'
      ), users AS (
        SELECT ${select("users", "u")} FROM public.users u
        WHERE u.organization_id = ${organizationId}
          AND EXISTS (SELECT 1 FROM enrollments e WHERE e.user_id = u.user_id)
      ), personas AS (
        SELECT ${select("personas", "p")}
        FROM public.personas p JOIN simulation_groups sg USING (simulation_group_id)
      ), student_interactions AS (
        SELECT ${select("student_interactions", "si")}
        FROM public.student_interactions si JOIN enrollments e USING (enrollment_id)
        JOIN personas p ON p.persona_id = si.persona_id AND p.simulation_group_id = e.simulation_group_id
      ), chats AS (
        SELECT ${select("chats", "c")}
        FROM public.chats c JOIN student_interactions si USING (student_interaction_id)
      ), messages AS (
        SELECT ${select("messages", "m")} FROM public.messages m JOIN chats c USING (chat_id)
      ), conversation_analytics_snapshots AS (
        SELECT ${select("conversation_analytics_snapshots", "s")}
        FROM public.conversation_analytics_snapshots s JOIN chats c USING (chat_id)
      ), conversation_metric_counts AS (
        SELECT ${select("conversation_metric_counts", "m")}
        FROM public.conversation_metric_counts m JOIN chats c USING (chat_id)
      ), conversation_recommendation_topics AS (
        SELECT ${select("conversation_recommendation_topics", "t")}
        FROM public.conversation_recommendation_topics t JOIN chats c USING (chat_id)
      )
      SELECT * FROM (${tx.unsafe(validatedSql)}) AS scoped_result LIMIT ${MAX_ANALYTICS_ROWS}
    `;
  });
}

module.exports = { MAX_ANALYTICS_ROWS, runScopedQuery, schemaDescription, validateAndNormalizeSql };
