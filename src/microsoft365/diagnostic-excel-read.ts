import { createHash } from "node:crypto";
import XlsxPopulate from "xlsx-populate";
import { GraphError, type GraphClient } from "./graph-client.ts";

const FILENAME = "DIAG_20261201_8938672a_C.xlsx";
const TARGET = `Facturas/PRUEBAS_EXCEL/${FILENAME}`;
const MAX_BYTES = 2_000_000;
type Metadata = { id?: string; name?: string; size?: number; file?: object };
export type DiagnosticResult = { status: "ok"; bytes: number; metadataBytes: number; sha256: string; workbookReadable: boolean } | { status: "error"; stage: string; httpStatus?: number };

/** Temporary, read-only diagnostic: exactly one fictitious workbook, no content in output. */
export async function diagnosticExcelRead(graph: Pick<GraphClient, "request" | "requestResponse">, driveId: string): Promise<DiagnosticResult> {
  let stage = "metadata";
  try {
    const root = `/drives/${encodeURIComponent(driveId)}`;
    const path = TARGET.split("/").map(encodeURIComponent).join("/");
    const meta = await graph.request<Metadata>(`${root}/root:/${path}?$select=id,name,size,file`);
    if (!meta.id || meta.name !== FILENAME || !meta.file || typeof meta.size !== "number" || meta.size <= 0 || meta.size > MAX_BYTES) return { status: "error", stage: "metadata_validation" };
    stage = "content";
    const response = await graph.requestResponse(`${root}/items/${encodeURIComponent(meta.id)}/content`);
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > MAX_BYTES) return { status: "error", stage: "content_size" };
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_BYTES) return { status: "error", stage: "content_size" };
    stage = "workbook";
    const workbook = await XlsxPopulate.fromDataAsync(bytes);
    return { status: "ok", bytes: bytes.length, metadataBytes: meta.size, sha256: createHash("sha256").update(bytes).digest("hex"), workbookReadable: Boolean(workbook.sheet(0)) };
  } catch (error) {
    return error instanceof GraphError ? { status: "error", stage, httpStatus: error.status } : { status: "error", stage };
  }
}
