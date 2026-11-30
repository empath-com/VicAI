const { planReconciliation } = require("../lambda/db_setup/migrations/1704111660000_patient_data_filepath_identity.js");
const groupRoutes = require("../lambda/lib/instructor/groupRoutes.js");

const GROUP = "group-1";
const PATIENT = "patient-1";
const BUCKET = "ingestion-bucket";
const key = (folder: string, name: string) => `${GROUP}/${PATIENT}/${folder}/${name}`;
const source = (folder: string, name: string) => `s3://embedding-bucket/${key(folder, name)}`;

function row(overrides: Record<string, unknown>) {
  return {
    file_id: "id",
    patient_id: PATIENT,
    filename: "file",
    filetype: "pdf",
    filepath: null,
    ingestion_status: "not processing",
    metadata: "",
    time_uploaded: null,
    ...overrides,
  };
}

function plan({ rows = [], s3Keys = [], sources = [] as string[], patientIds = [PATIENT] }: {
  rows?: ReturnType<typeof row>[];
  s3Keys?: string[];
  sources?: string[];
  patientIds?: string[];
}) {
  return planReconciliation({
    rows,
    s3Keys,
    embeddedSources: new Map([[PATIENT, sources]]),
    patientIds: new Set(patientIds),
    bucket: BUCKET,
  });
}

describe("patient_data filepath migration planner", () => {
  it("re-links a row that lost its filepath to its S3 document", () => {
    const result = plan({
      rows: [
        row({ file_id: "kb", filename: "kb_v2", metadata: "notes" }),
        row({ file_id: "kb2", filename: "kb_v2b", filepath: key("documents", "kb_v2b.pdf"), ingestion_status: "completed" }),
      ],
      s3Keys: [key("documents", "kb_v2.pdf"), key("documents", "kb_v2b.pdf")],
      sources: [source("documents", "kb_v2.pdf"), source("documents", "kb_v2b.pdf")],
    });

    expect(result.updates).toEqual([
      { file_id: "kb", filepath: key("documents", "kb_v2.pdf"), ingestion_status: "completed" },
    ]);
    expect(result.inserts).toEqual([]);
    expect(result.deletes).toEqual([]);
  });

  it("gives a same-named file in another folder its own row", () => {
    const result = plan({
      rows: [row({ file_id: "shared", filename: "kb", filepath: key("info", "kb.pdf"), metadata: "shared notes" })],
      s3Keys: [key("documents", "kb.pdf"), key("info", "kb.pdf")],
      sources: [],
    });

    expect(result.updates).toEqual([]);
    expect(result.deletes).toEqual([]);
    expect(result.inserts).toEqual([
      expect.objectContaining({
        filepath: key("documents", "kb.pdf"),
        metadata: "shared notes",
        ingestion_status: "not processing",
        s3_bucket_reference: BUCKET,
      }),
    ]);
  });

  it("keeps the best row per filepath and drops duplicates", () => {
    const result = plan({
      rows: [
        row({ file_id: "old", filepath: key("info", "file.pdf") }),
        row({ file_id: "best", filepath: key("info", "file.pdf"), metadata: "notes" }),
      ],
      s3Keys: [key("info", "file.pdf")],
    });

    expect(result.deletes).toEqual(["old"]);
    expect(result.updates).toEqual([]);
  });

  it("deletes rows that match no S3 object", () => {
    const result = plan({
      rows: [
        row({ file_id: "null-path", filename: "gone" }),
        row({ file_id: "stale", filename: "deleted", filepath: key("documents", "deleted.pdf") }),
      ],
      s3Keys: [],
    });

    expect(result.deletes.sort()).toEqual(["null-path", "stale"]);
  });

  it("marks completed documents without embeddings for re-ingestion", () => {
    const result = plan({
      rows: [row({ file_id: "wiped", filepath: key("documents", "file.pdf"), ingestion_status: "completed" })],
      s3Keys: [key("documents", "file.pdf")],
      sources: [],
    });

    expect(result.updates).toEqual([
      { file_id: "wiped", filepath: key("documents", "file.pdf"), ingestion_status: "not processing" },
    ]);
  });

  it("keeps rows for profile pictures and ignores files of deleted patients", () => {
    const result = plan({
      rows: [row({ file_id: "pic", filename: "patient-1_profile_pic", filetype: "png", filepath: key("profile_picture", "patient-1_profile_pic.png") })],
      s3Keys: [key("profile_picture", "patient-1_profile_pic.png"), `${GROUP}/deleted-patient/documents/kb.pdf`],
    });

    expect(result).toEqual({ updates: [], inserts: [], deletes: [] });
  });
});

describe("PUT /instructor/update_metadata", () => {
  function createSql(responses: Array<(text: string, values: unknown[]) => unknown>) {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const sql = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("?");
      queries.push({ text, values });
      const next = responses.shift();
      return next ? next(text, values) : [];
    });
    return { sql, queries };
  }

  const event = (params: Record<string, string>) => ({
    queryStringParameters: { patient_id: PATIENT, filename: "kb", filetype: "pdf", ...params },
    body: JSON.stringify({ metadata: "notes" }),
  });

  it("creates the row with the full S3 key when it does not exist yet", async () => {
    const { sql, queries } = createSql([
      () => [{ simulation_group_id: GROUP }],
      () => [],
      () => [{ filepath: key("documents", "kb.pdf") }],
    ]);
    const response = { statusCode: 0, body: "" };

    await groupRoutes["PUT /instructor/update_metadata"]({
      event: event({ folder_type: "documents" }),
      sqlConnection: sql,
      response,
    });

    expect(response.statusCode).toBe(200);
    expect(queries[1].values).toContain(key("documents", "kb.pdf"));
    expect(queries[2].text).toContain('INSERT INTO "patient_data"');
    expect(queries[2].values).toContain(key("documents", "kb.pdf"));
  });

  it("updates instead when ingestion created the row concurrently", async () => {
    const { sql, queries } = createSql([
      () => [{ simulation_group_id: GROUP }],
      () => [],
      () => {
        throw Object.assign(new Error("duplicate key"), { code: "23505" });
      },
      () => [{ filepath: key("info", "kb.pdf") }],
    ]);
    const response = { statusCode: 0, body: "" };

    await groupRoutes["PUT /instructor/update_metadata"]({
      event: event({ folder_type: "info" }),
      sqlConnection: sql,
      response,
    });

    expect(response.statusCode).toBe(200);
    expect(queries[3].text).toContain('UPDATE "patient_data"');
  });

  it("never inserts rows for legacy requests without folder_type", async () => {
    const { sql, queries } = createSql([() => []]);
    const response = { statusCode: 0, body: "" };

    await groupRoutes["PUT /instructor/update_metadata"]({
      event: event({}),
      sqlConnection: sql,
      response,
    });

    expect(response.statusCode).toBe(404);
    expect(queries.some(({ text }) => text.includes("INSERT"))).toBe(false);
  });

  it("rejects unknown folders", async () => {
    const { sql } = createSql([]);
    const response = { statusCode: 0, body: "" };

    await groupRoutes["PUT /instructor/update_metadata"]({
      event: event({ folder_type: "../other" }),
      sqlConnection: sql,
      response,
    });

    expect(response.statusCode).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });
});
