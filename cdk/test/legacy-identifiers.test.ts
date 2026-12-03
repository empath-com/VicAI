/**
 * EC's schema used different table and column names (sessions, enrolments, patients,
 * student_sent, time_sent, patient_id). The merged code runs against the GENRx2 schema
 * (chats, enrollments, personas, sender_type, sent_at, persona_id), so EC names must not
 * survive a port into SQL. API parameter names such as patient_id are part of the public
 * request contract and are only flagged when they appear inside the SQL text itself;
 * values interpolated with ${...} are not SQL identifiers and are ignored.
 *
 * Scope: SQL inside tagged templates (sql`...`, sqlConnection`...`, tx`...`) and .sql files
 * under cdk/lambda and cdk/socket-server. Not scanned: legacy/, node_modules, migrations
 * (004-006 and the ETL legitimately mention EC names), and __tests__/equivalence/legacy.
 */
import * as fs from "fs";
import * as path from "path";

const cdkRoot = path.join(__dirname, "..");
const scannedRoots = ["lambda", "socket-server"].map((name) => path.join(cdkRoot, name));
const skippedDirectories = new Set(["node_modules", "legacy", "migrations", "cdk.out"]);
const legacyIdentifiers = /\b(sessions|enrolments|patients|student_sent|time_sent|patient_id)\b/gi;

function collectFiles(directory: string, files: string[] = []): string[] {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (skippedDirectories.has(entry.name)) continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) collectFiles(fullPath, files);
    else if (/\.(js|ts|sql)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) files.push(fullPath);
  }
  return files;
}

function sqlTextOf(file: string): string[] {
  const source = fs.readFileSync(file, "utf8");
  if (file.endsWith(".sql")) return [source];
  // Whole-line comments may hold commented-out templates with unbalanced backticks.
  const code = source.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  const tagged = /\b\w*(?:sql|tx|trx)\w*`([^`]*)`/gi;
  return [...code.matchAll(tagged)].map((match) => match[1]);
}

function findLegacyIdentifiers(sql: string): string[] {
  const text = sql.replace(/\$\{[^}]*\}/g, "").replace(/--.*$/gm, "");
  return [...text.matchAll(legacyIdentifiers)].map((match) => match[1].toLowerCase());
}

describe("EC identifiers in SQL", () => {
  const files = scannedRoots.flatMap((root) => collectFiles(root));

  it("scans the Lambda and socket-server sources", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it("finds no EC table or column names in SQL", () => {
    const violations = files.flatMap((file) => {
      const relative = path.relative(cdkRoot, file).split(path.sep).join("/");
      if (relative.includes("__tests__/equivalence/legacy/")) return [];
      return sqlTextOf(file).flatMap((sql) => findLegacyIdentifiers(sql).map((name) => `${relative}: ${name}`));
    });
    expect(violations).toEqual([]);
  });

  it("detects the identifiers it is meant to forbid", () => {
    expect(findLegacyIdentifiers('SELECT student_sent, time_sent FROM "sessions" JOIN patients')).toEqual([
      "student_sent",
      "time_sent",
      "sessions",
      "patients",
    ]);
    expect(findLegacyIdentifiers("WHERE persona_id = ${patient_id} -- patients")).toEqual([]);
  });
});
