import assert from "node:assert/strict";
import test from "node:test";
import { DocumentIntelligenceDocumentClassifier } from "../classification/document-intelligence-classifier.ts";
import { DocumentReviewError } from "./document-review-error.ts";
import { AttachmentProcessor, MemoryDocumentRepository, MemoryInvoiceRegistry, MemoryProcessStore, MemorySupplierDirectory } from "./index.ts";
import type { AttachmentInput, DocumentClassifier, DocumentKind } from "./types.ts";

const input = (attachmentId = "a-1"): AttachmentInput => ({
  messageId: "message-1", attachmentId, sender: "billing@example.test", receivedAt: "2026-09-07T10:00:00Z",
  originalFilename: `${attachmentId}.pdf`, contentType: "application/pdf", content: new Uint8Array([37, 80, 68, 70]),
});
const invoice = { supplierName: "ACME", invoiceNumber: "F-42", invoiceDate: "2026-09-01", dueDate: "2026-10-01", taxableBase: "100", vatAmount: "21", totalAmount: "121", currency: "EUR" };

function setup(options: { kind?: DocumentKind; extracted?: typeof invoice; extractionErrorFor?: string; supplierName?: string; classifier?: DocumentClassifier; documentError?: DocumentReviewError } = {}) {
  const processStore = new MemoryProcessStore();
  const documents = new MemoryDocumentRepository();
  const registry = new MemoryInvoiceRegistry();
  const supplierDirectory = new MemorySupplierDirectory(options.supplierName === "missing" ? [] : [{ supplierId: "SUP-1", legalName: options.supplierName ?? "ACME", active: true }]);
  let extractionCalls = 0;
  const processor = new AttachmentProcessor({
    classifier: options.classifier ?? { classify: async () => ({ kind: options.kind ?? "invoice", confidence: 0.99, reasons: ["test"] }) },
    extractor: { extract: async (attachment) => {
      extractionCalls += 1;
      if (options.documentError) throw options.documentError;
      if (attachment.attachmentId === options.extractionErrorFor) throw new Error("Unreadable PDF");
      return { invoice: options.extracted ?? invoice, confidence: { totalAmount: 0.99 } };
    } },
    processStore, documents, registry, supplierDirectory,
    now: () => new Date("2026-09-07T12:00:00Z"),
  });
  return { processor, processStore, documents, registry, extractionCalls: () => extractionCalls };
}

test("completes and correlates a valid invoice", async () => {
  const context = setup();
  const result = await context.processor.process(input());
  assert.equal(result.state, "completed");
  assert.match(result.documentUrl ?? "", /^memory:\/\/documents\//);
  assert.equal(context.documents.documents.size, 1);
  assert.equal(context.registry.entries.size, 1);
  assert.equal(result.input.messageId, "message-1");
});

test("keeps every invoice line when persisting a multi-concept invoice", async () => {
  const context = setup({ extracted: { ...invoice, lines: [{ description: "MÁRKETING digital", amount: "20.00" }, { description: "Mantenimiento web", amount: "101.00" }] } });
  assert.equal((await context.processor.process(input())).state, "completed");
  const stored = [...context.registry.entries.values()][0];
  assert.deepEqual(stored?.invoice.lines, [{ description: "MÁRKETING digital", amount: "20.00" }, { description: "Mantenimiento web", amount: "101.00" }]);
});

test("diverts non-invoices without extraction", async () => {
  const context = setup({ kind: "bank_settlement" });
  const result = await context.processor.process(input());
  assert.equal(result.state, "diverted");
  assert.equal(result.exception?.code, "EX-03");
  assert.equal(result.documentKind, "bank_settlement");
  assert.equal(result.classificationConfidence, 0.99);
  assert.equal(context.extractionCalls(), 0);
});

test("creates a review exception for incomplete extraction", async () => {
  const context = setup({ extracted: { ...invoice, supplierName: undefined } as unknown as typeof invoice });
  const result = await context.processor.process(input());
  assert.equal(result.state, "review_required");
  assert.equal(result.exception?.code, "EX-05");
  assert.equal(context.documents.documents.size, 0);
});

test("keeps an IRPF-only invoice in review without archiving or registering it", async () => {
  const context = setup({ extracted: { ...invoice, vatAmount: "0", irpfRate: 15, irpfAmount: "-15.00", totalAmount: "85.00" } });
  const result = await context.processor.process(input());
  assert.equal(result.state, "review_required");
  assert.equal(result.exception?.reason, "Invoice with IRPF and no VAT requires review");
  assert.equal(context.documents.documents.size, 0);
  assert.equal(context.registry.entries.size, 0);
});

test("reports an unresolved supplier alongside extraction issues", async () => {
  const context = setup({ supplierName: "missing", extracted: { ...invoice, totalAmount: "122" } });
  const result = await context.processor.process(input());
  assert.equal(result.state, "review_required");
  assert.equal(result.exception?.code, "EX-06");
  assert.deepEqual(result.exception?.issues?.map(issue => issue.code), ["amount_mismatch", "supplier_not_found"]);
});

test("uses an exact active supplier NIF match before confidence validation", async () => {
  const processor = new AttachmentProcessor({
    classifier: { classify: async () => ({ kind: "invoice", confidence: 0.99, reasons: ["test"] }) },
    extractor: { extract: async () => ({
      invoice: { ...invoice, supplierName: "Carlota", supplierTaxId: "48216083X", vatAmount: "0", irpfRate: 15, irpfAmount: "-15.00", totalAmount: "85.00" },
      confidence: { supplierName: 0.1, supplierTaxId: 0.1, totalAmount: 0.99 },
    }) },
    processStore: new MemoryProcessStore(), documents: new MemoryDocumentRepository(), registry: new MemoryInvoiceRegistry(),
    supplierDirectory: new MemorySupplierDirectory([{ supplierId: "CARLOTA", legalName: "Carlota Comulada Aragon", taxId: "48216083X", active: true }]),
  });
  const result = await processor.process(input("carlota-irpf"));
  assert.equal(result.state, "review_required");
  assert.equal(result.exception?.code, "EX-05");
  assert.equal(result.exception?.reason, "Invoice with IRPF and no VAT requires review");
});

test("allows an invoice with both documented IRPF and VAT", async () => {
  const context = setup({ extracted: { ...invoice, irpfRate: 15, irpfAmount: "-15.00", totalAmount: "106.00" } });
  assert.equal((await context.processor.process(input())).state, "completed");
});

test("requires a unique active supplier master match before archiving", async () => {
  const context = setup({ supplierName: "missing" });
  const result = await context.processor.process(input());
  assert.equal(result.state, "review_required");
  assert.equal(result.exception?.issues?.[0]?.code, "supplier_not_found");
  assert.equal(context.documents.documents.size, 0);
});

test("allows the bounded confidence profile only for an explicitly approved exact NIF match", async () => {
  const endesa = {
    supplierName: "Endesa Energía, S.A. Unipersonal.", supplierTaxId: "A81948077.", invoiceNumber: "P26CON037623604",
    invoiceDate: "2026-09-05", taxableBase: "320.01", vatAmount: "67.20", totalAmount: "387.21", currency: "EUR",
  };
  const approved = new AttachmentProcessor({
    classifier: { classify: async () => ({ kind: "invoice", confidence: 0.99, reasons: ["test"] }) },
    extractor: { extract: async () => ({ invoice: endesa, confidence: { supplierTaxId: 0.683, vatAmount: 0.681, totalAmount: 0.889 } }) },
    processStore: new MemoryProcessStore(), documents: new MemoryDocumentRepository(), registry: new MemoryInvoiceRegistry(),
    supplierDirectory: new MemorySupplierDirectory([{ supplierId: "ENDESA", legalName: "Endesa Energía, S.A. Unipersonal", taxId: "A81948077", active: true, allowReducedConfidence: true }]),
  });
  assert.equal((await approved.process(input())).state, "completed");

  const notApproved = new AttachmentProcessor({
    classifier: { classify: async () => ({ kind: "invoice", confidence: 0.99, reasons: ["test"] }) },
    extractor: { extract: async () => ({ invoice: endesa, confidence: { supplierTaxId: 0.683, vatAmount: 0.681, totalAmount: 0.889 } }) },
    processStore: new MemoryProcessStore(), documents: new MemoryDocumentRepository(), registry: new MemoryInvoiceRegistry(),
    supplierDirectory: new MemorySupplierDirectory([{ supplierId: "ENDESA", legalName: "Endesa Energía, S.A. Unipersonal", taxId: "A81948077", active: true }]),
  });
  assert.equal((await notApproved.process(input())).state, "review_required");
});

test("flags a second invoice with the same business key", async () => {
  const context = setup();
  assert.equal((await context.processor.process(input("first"))).state, "completed");
  const duplicate = await context.processor.process(input("second"));
  assert.equal(duplicate.state, "review_required");
  assert.equal(duplicate.exception?.code, "EX-07");
  assert.equal(context.registry.entries.size, 1);
});

test("replays terminal processes without side effects", async () => {
  const context = setup();
  const first = await context.processor.process(input());
  const replay = await context.processor.process(input());
  assert.equal(first.idempotentReplay, false);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(context.extractionCalls(), 1);
  assert.equal(context.registry.entries.size, 1);
});

test("retries a review caused by a transient technical failure", async () => {
  const context = setup({ extractionErrorFor: "retry" });
  const first = await context.processor.process(input("retry"));
  assert.equal(first.state, "review_required");
  assert.equal(first.exception?.retryable, true);
  const retry = await context.processor.process(input("retry"));
  assert.equal(retry.state, "review_required");
  assert.equal(retry.idempotentReplay, false);
  assert.equal(context.extractionCalls(), 2);
});

test("keeps oversized PDFs in review without calling Document Intelligence", async () => {
  const classifier = new DocumentIntelligenceDocumentClassifier("https://document.test", {
    getAccessToken: async () => assert.fail("Oversized PDF must be rejected before fetching a token"),
  });
  const context = setup({ classifier });
  const attachment = { ...input(), content: new Uint8Array(4 * 1024 * 1024 + 1) };
  const first = await context.processor.process(attachment);
  assert.equal(first.state, "review_required");
  assert.equal(first.exception?.code, "EX-02");
  assert.equal(first.exception?.retryable, false);
  assert.equal((await context.processor.process(attachment)).idempotentReplay, true);
  assert.equal(context.extractionCalls(), 0);
});

test("does not re-extract a PDF flagged for permanent manual review", async () => {
  const context = setup({ documentError: new DocumentReviewError("EX-05", "Multiple invoice numbers") });
  const first = await context.processor.process(input());
  assert.equal(first.state, "review_required");
  assert.equal(first.exception?.code, "EX-05");
  assert.equal(first.exception?.retryable, false);
  assert.equal((await context.processor.process(input())).idempotentReplay, true);
  assert.equal(context.extractionCalls(), 1);
  assert.equal(context.documents.documents.size, 0);
  assert.equal(context.registry.entries.size, 0);
});

test("isolates a failed attachment from the remaining message", async () => {
  const context = setup({ extractionErrorFor: "bad" });
  const results = await context.processor.processAll([input("bad"), input("good")]);
  assert.deepEqual(results.map((result) => result.state), ["review_required", "completed"]);
  assert.equal(results[0].exception?.code, "EX-04");
});

test("routes an explicitly identified credit note to review before fiscal registration", async () => {
  const context = setup({
    classifier: { classify: async () => ({
      kind: "invoice", confidence: 0.95, reasons: ["invoice"],
      recognizedText: "Abono\nAbono - por favor no pagar.",
    }) },
  });
  const result = await context.processor.process(input());
  assert.equal(result.state, "review_required");
  assert.equal(result.exception?.reason, "Credit document requires fiscal review");
  assert.equal(context.extractionCalls(), 0);
  assert.equal(context.registry.entries.size, 0);
  assert.equal(context.documents.documents.size, 0);
});
