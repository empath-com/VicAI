function createReplay(sqlScript, sdkScript) {
  const queries = [];
  const calls = [];
  const unexpected = [];
  const fragment = Symbol("SQL fragment");
  const typed = Symbol("Typed SQL parameter");

  function fail(message) {
    // Legacy handlers can catch these exceptions; still fail the test.
    unexpected.push(message);
    throw new Error(message);
  }

  function take(script, index, label) {
    if (index >= script.length) fail(`Unscripted ${label}`);
    return structuredClone(script[index]);
  }

  function record(text, params, helpers) {
    const index = queries.length;
    const normalized = text.trim().replace(/\s+/g, " ").replace(/ ;$/, ";");
    queries.push(structuredClone({ text: normalized, params, helpers }));
    const step = take(sqlScript, index, `SQL #${index + 1}: ${normalized}`);
    if (step.reject) throw new Error(step.reject);
    return step;
  }

  function pendingQuery(text, params, helpers = []) {
    let result;
    return {
      [fragment]: true, text, params, helpers,
      then(resolve, reject) {
        result ??= Promise.resolve().then(() => record(text, params, helpers));
        return result.then(resolve, reject);
      },
    };
  }

  function sql(strings, ...values) {
    if (!Array.isArray(strings?.raw)) {
      if (typeof strings === "string" && !values.length) {
        const identifier = strings.split(".").map((part) => `"${part.replace(/"/g, '""')}"`).join(".");
        return { [fragment]: true, text: identifier, params: [], helpers: [{ __sqlIdentifier: strings }] };
      }
      if (strings && typeof strings === "object") {
        // Builder SQL depends on its surrounding syntax. Preserve the exact helper
        // inputs as an opaque fragment rather than treating them as bind values.
        return { [fragment]: true, text: "<sql-builder>", params: [],
          helpers: [{ __sqlBuilder: { input: strings, columns: values } }] };
      }
      fail("Unimplemented postgres helper");
    }
    const params = [];
    const helpers = [];
    let text = strings[0];
    for (const [i, value] of values.entries()) {
      if (value?.[fragment]) {
        text += value.text.replace(/\$(\d+)/g, (_, n) => `$${params.length + Number(n)}`);
        params.push(...value.params);
        helpers.push(...value.helpers);
      } else {
        params.push(value?.[typed] ?? value);
        text += `$${params.length}`;
      }
      text += strings[i + 1];
    }
    return pendingQuery(text, params, helpers);
  }

  sql.json = (value) => ({ [typed]: { __sqlJson: value } });
  sql.array = (value, type) => ({ [typed]: { __sqlArray: value, type } });
  sql.unsafe = (text, params = []) => pendingQuery(text, params, [{ __sqlUnsafe: text }]);
  sql.begin = async (useTransaction) => useTransaction(sql);

  function sdk(module, command, input) {
    const index = calls.length;
    calls.push({ module, command, input: structuredClone(input) });
    const step = take(sdkScript, index, `SDK #${index + 1}: ${command}`);
    if (step.command !== command) fail(`Expected ${step.command}, received ${command}`);
    if (step.reject) throw new Error(step.reject);
    return step.result;
  }

  function verify() {
    expect(unexpected).toEqual([]);
    expect(queries).toHaveLength(sqlScript.length);
    expect(calls).toHaveLength(sdkScript.length);
  }

  return { sql, sdk, queries, calls, verify };
}

module.exports = { createReplay };
