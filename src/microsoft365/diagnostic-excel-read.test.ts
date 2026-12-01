import { strict as assert } from "node:assert";
import { test } from "node:test";
import XlsxPopulate from "xlsx-populate";
import { diagnosticExcelRead } from "./diagnostic-excel-read.ts";
import { GraphClient, GraphError } from "./graph-client.ts";

const filename = "DIAG_20261201_8938672a_C.xlsx";
test("diagnostic reads only the named fictitious workbook and reports no cell content", async () => {
  const wb = await XlsxPopulate.fromBlankAsync();
  wb.sheet(0).cell("A1").value("PRIVATE_TEST_SENTINEL");
  const bytes = await wb.outputAsync();
  const paths: string[] = [];
  const graph = {
    request: async (path: string) => { paths.push(path); return { id: "item1", name: filename, file: {}, size: bytes.length }; },
    requestResponse: async (path: string) => { paths.push(path); return new Response(bytes); },
  } as unknown as GraphClient;
  const result = await diagnosticExcelRead(graph, "drive");
  assert.equal(result.status, "ok");
  if (result.status === "ok") { assert.equal(result.bytes, bytes.length); assert.equal(result.workbookReadable, true); }
  assert.match(paths[0]!, /Facturas\/PRUEBAS_EXCEL\/DIAG_20261201_8938672a_C\.xlsx/);
  assert.equal(paths[1], "/drives/drive/items/item1/content");
  assert.equal(JSON.stringify(result).includes("PRIVATE_TEST_SENTINEL"), false);
});

test("diagnostic fails closed for unexpected metadata and sanitizes Graph errors", async () => {
  let downloaded = false;
  const mismatch = { request: async () => ({ id: "id", name: "other.xlsx", file: {}, size: 10 }), requestResponse: async () => { downloaded = true; return new Response(); } } as unknown as GraphClient;
  assert.deepEqual(await diagnosticExcelRead(mismatch, "drive"), { status: "error", stage: "metadata_validation" });
  assert.equal(downloaded, false);
  const failure = { request: async () => { throw new GraphError(403, "secret contents", "secret path"); } } as unknown as GraphClient;
  assert.deepEqual(await diagnosticExcelRead(failure, "drive"), { status: "error", stage: "metadata", httpStatus: 403 });
});
