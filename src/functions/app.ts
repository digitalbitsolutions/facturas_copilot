import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from "@azure/functions";
import { assignExceptionRequest, decideReconciliationRequest, importBankRequest, importPaymentForecastRequest, proposeReconciliationRequest, reconcileBankRequest, resolveExceptionRequest, validateInvoiceRequest } from "../api/services.ts";
import { DocumentIntelligenceDocumentClassifier } from "../classification/index.ts";
import { DocumentIntelligenceInvoiceExtractor } from "../extraction/index.ts";
import { resolveSupplierIdentity, validateInvoice, validationConfigForSupplier } from "../invoices/index.ts";
import { bankImportConfigForProfile, GraphClient, ManagedIdentityTokenProvider, SharePointBankPoller, SharePointDocumentRepository, SharePointExceptionResolutionStore, SharePointInvoiceMailboxPoller, SharePointInvoiceRegistry, SharePointPaymentForecastPoller, SharePointPaymentQueryProjector, SharePointProcessStore, SharePointRecipientDirectory, SharePointReconciliationStore, SharePointSupplierDirectory } from "../microsoft365/index.ts";
import { AttachmentProcessor } from "../processing/index.ts";
import { diagnosticExcelRead } from "../microsoft365/diagnostic-excel-read.ts";

// Temporary probe; its annual schedule prevents normal recurring execution.
// runOnStartup can fire once per host instance, including after restarts.
app.timer("diagnosticExcelReadOnce", {
  schedule: "0 0 0 1 1 *",
  runOnStartup: true,
  handler: async (_timer, context) => {
    if (Date.now() >= Date.parse("2026-12-01T04:00:00Z")) { context.log("GRAPH_EXCEL_READ_PROBE expired"); return; }
    const driveId = process.env.M365_SHAREPOINT_DRIVE_ID;
    if (!driveId) { context.log("GRAPH_EXCEL_READ_PROBE", { status: "error", stage: "configuration" }); return; }
    const result = await diagnosticExcelRead(new GraphClient(new ManagedIdentityTokenProvider()), driveId);
    context.log("GRAPH_EXCEL_READ_PROBE", result);
  },
});

function json(status: number, body: unknown): HttpResponseInit {
  return { status, jsonBody: body, headers: { "content-type": "application/json; charset=utf-8" } };
}

async function execute(request: HttpRequest, context: InvocationContext, operation: (body: unknown) => unknown): Promise<HttpResponseInit> {
  try {
    return json(200, operation(await request.json()));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid request";
    context.warn("Request rejected", { message });
    return json(400, { error: { code: "invalid_request", message } });
  }
}

app.http("health", {
  route: "health", methods: ["GET"], authLevel: "anonymous",
  handler: async () => json(200, { status: "ok", service: "facturas-copilot", version: "3.0" }),
});

app.http("validateInvoice", {
  route: "invoices/validate", methods: ["POST"], authLevel: "anonymous",
  handler: (request, context) => execute(request, context, validateInvoiceRequest),
});

app.http("extractInvoice", {
  route: "invoices/extract", methods: ["POST"], authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      const contentType = request.headers.get("content-type")?.split(";", 1)[0].toLowerCase();
      if (contentType !== "application/pdf") return json(415, { error: { code: "unsupported_media_type", message: "Send the PDF as application/pdf" } });
      const content = new Uint8Array(await request.arrayBuffer());
      const attachment = {
        messageId: request.headers.get("x-message-id") ?? "manual-pilot",
        attachmentId: request.headers.get("x-attachment-id") ?? crypto.randomUUID(),
        sender: request.headers.get("x-sender") ?? "manual-pilot",
        receivedAt: new Date().toISOString(),
        originalFilename: request.headers.get("x-filename") ?? "invoice.pdf",
        contentType, content,
      };
      const cognitiveTokenProvider = new ManagedIdentityTokenProvider("https://cognitiveservices.azure.com/");
      const classification = await new DocumentIntelligenceDocumentClassifier(
        requiredSetting("DOCUMENT_INTELLIGENCE_ENDPOINT"), cognitiveTokenProvider,
      ).classify(attachment);
      if (classification.kind !== "invoice") {
        return json(200, { classification, extractionSkipped: true });
      }
      const extractor = new DocumentIntelligenceInvoiceExtractor(
        requiredSetting("DOCUMENT_INTELLIGENCE_ENDPOINT"),
        cognitiveTokenProvider,
      );
      const extraction = await extractor.extract(attachment, { recognizedText: classification.recognizedText });
      const supplierDirectory = new SharePointSupplierDirectory(
        new GraphClient(new ManagedIdentityTokenProvider()),
        requiredSetting("M365_SHAREPOINT_SITE_ID"),
        process.env.M365_SUPPLIERS_LIST ?? "MaestroProveedores",
      );
      const supplierIdentity = resolveSupplierIdentity(extraction.invoice, await supplierDirectory.listActive());
      const resolvedInvoice = supplierIdentity.status === "matched"
        ? { ...extraction.invoice, supplierName: supplierIdentity.supplier.legalName, supplierTaxId: supplierIdentity.supplier.taxId ?? extraction.invoice.supplierTaxId }
        : extraction.invoice;
      const fieldSources = supplierIdentity.status === "matched"
        ? { ...extraction.fieldSources, supplierName: "master_match" as const, supplierTaxId: "master_match" as const }
        : extraction.fieldSources;
      const invoiceValidation = validateInvoice(resolvedInvoice, extraction.confidence, validationConfigForSupplier(undefined, supplierIdentity), fieldSources);
      const validation = supplierIdentity.status === "matched"
        ? invoiceValidation
        : { valid: false as const, issues: invoiceValidation.valid ? [supplierIdentity.issue] : [...invoiceValidation.issues, supplierIdentity.issue] };
      return json(200, { classification, ...extraction, supplierIdentity, validation });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Extraction failed";
      context.error("Invoice extraction failed", { message });
      return json(502, { error: { code: "extraction_failed", message } });
    }
  },
});

app.http("importBankBatch", {
  route: "bank/import", methods: ["POST"], authLevel: "anonymous",
  handler: (request, context) => execute(request, context, importBankRequest),
});

app.http("reconcileBankBatch", {
  route: "bank/reconcile", methods: ["POST"], authLevel: "anonymous",
  handler: (request, context) => execute(request, context, reconcileBankRequest),
});

app.http("importPaymentForecast", {
  route: "payment-forecasts/import", methods: ["POST"], authLevel: "anonymous",
  handler: (request, context) => execute(request, context, importPaymentForecastRequest),
});

function exceptionResolutionStore(): SharePointExceptionResolutionStore {
  return new SharePointExceptionResolutionStore(
    new GraphClient(new ManagedIdentityTokenProvider()),
    requiredSetting("M365_SHAREPOINT_SITE_ID"),
    process.env.M365_EXCEPTIONS_LIST ?? "Excepciones",
    process.env.M365_INVOICE_PROCESSES_LIST ?? "ProcesosFacturas",
  );
}

function reconciliationStore(): SharePointReconciliationStore {
  return new SharePointReconciliationStore(
    new GraphClient(new ManagedIdentityTokenProvider()), requiredSetting("M365_SHAREPOINT_SITE_ID"),
    process.env.M365_RECONCILIATIONS_LIST ?? "Conciliaciones", process.env.M365_BANK_MOVEMENTS_LIST ?? "MovimientosBancarios",
  );
}

app.http("proposeReconciliations", {
  route: "bank/reconciliations/propose", methods: ["POST"], authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      const proposals = proposeReconciliationRequest(await request.json());
      const store = reconciliationStore();
      return json(200, { proposals: await Promise.all(proposals.map((proposal) => store.propose(proposal))) });
    } catch (error) { const message = error instanceof Error ? error.message : "Invalid request"; context.warn("Reconciliation proposal rejected", { message }); return json(400, { error: { code: "invalid_request", message } }); }
  },
});

app.http("decideReconciliation", {
  route: "bank/reconciliations/decide", methods: ["POST"], authLevel: "anonymous",
  handler: async (request, context) => {
    try { const input = decideReconciliationRequest(await request.json()); return json(200, { reconciliationId: input.reconciliationId, responsible: input.responsible, ...await reconciliationStore().decide(input) }); }
    catch (error) { const message = error instanceof Error ? error.message : "Invalid request"; context.warn("Reconciliation decision rejected", { message }); return json(400, { error: { code: "invalid_request", message } }); }
  },
});

app.http("assignException", {
  route: "exceptions/assign", methods: ["POST"], authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      const input = assignExceptionRequest(await request.json());
      await exceptionResolutionStore().assign(input.exceptionId, input.responsible);
      return json(200, { ...input, state: "EnRevision" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid request";
      context.warn("Exception assignment rejected", { message });
      return json(400, { error: { code: "invalid_request", message } });
    }
  },
});

app.http("resolveException", {
  route: "exceptions/resolve", methods: ["POST"], authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      const input = resolveExceptionRequest(await request.json());
      const result = await exceptionResolutionStore().resolve(input);
      return json(200, { exceptionId: input.exceptionId, responsible: input.responsible, ...result });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid request";
      context.warn("Exception resolution rejected", { message });
      return json(400, { error: { code: "invalid_request", message } });
    }
  },
});

function requiredSetting(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing app setting ${name}`);
  return value;
}

app.timer("pollBankExtracts", {
  schedule: process.env.BANK_IMPORT_SCHEDULE ?? "0 */10 * * * *",
  handler: async (_timer, context) => {
    try {
      const poller = new SharePointBankPoller(new GraphClient(new ManagedIdentityTokenProvider()), {
        siteId: requiredSetting("M365_SHAREPOINT_SITE_ID"),
        driveId: requiredSetting("M365_SHAREPOINT_DRIVE_ID"),
        incomingFolder: process.env.M365_BANK_FOLDER ?? "ExtractosBancarios",
        processedFolder: process.env.M365_BANK_PROCESSED_FOLDER ?? "Procesados",
        errorFolder: process.env.M365_BANK_ERROR_FOLDER ?? "Errores",
        importsList: process.env.M365_BANK_IMPORTS_LIST ?? "ImportacionesBancarias",
        movementsList: process.env.M365_BANK_MOVEMENTS_LIST ?? "MovimientosBancarios",
        exceptionsList: process.env.M365_EXCEPTIONS_LIST ?? "Excepciones",
        importConfig: bankImportConfigForProfile(process.env.BANK_IMPORT_PROFILE),
      });
      const result = await poller.run();
      context.log("Bank extract polling completed", result);
    } catch (error) {
      context.error("Bank extract polling failed", error);
      throw error;
    }
  },
});

app.timer("pollPaymentForecasts", {
  schedule: process.env.PAYMENT_FORECAST_IMPORT_SCHEDULE ?? "15 */10 * * * *",
  handler: async (_timer, context) => {
    if (process.env.PAYMENT_FORECAST_IMPORT_ENABLED?.toLowerCase() !== "true") { context.log("Payment forecast import is disabled"); return; }
    const poller = new SharePointPaymentForecastPoller(new GraphClient(new ManagedIdentityTokenProvider()), {
      siteId: requiredSetting("M365_SHAREPOINT_SITE_ID"), driveId: requiredSetting("M365_SHAREPOINT_DRIVE_ID"),
      incomingFolder: process.env.M365_PAYMENT_FORECAST_FOLDER ?? "PrevisionesPagos", processedFolder: process.env.M365_PAYMENT_FORECAST_PROCESSED_FOLDER ?? "ProcesadosPrevisiones", errorFolder: process.env.M365_PAYMENT_FORECAST_ERROR_FOLDER ?? "ErroresPrevisiones",
      importsList: process.env.M365_PAYMENT_FORECAST_IMPORTS_LIST ?? "ImportacionesPrevisiones", forecastsList: process.env.M365_PAYMENT_FORECASTS_LIST ?? "PrevisionesPagos", historyList: process.env.M365_PAYMENT_FORECAST_HISTORY_LIST ?? "HistorialPrevisiones", exceptionsList: process.env.M365_EXCEPTIONS_LIST ?? "Excepciones",
    });
    const result = await poller.run(); context.log("Payment forecast polling completed", result);
  },
});

app.timer("syncPaymentQueries", {
  schedule: process.env.PAYMENT_QUERY_SYNC_SCHEDULE ?? "45 */10 * * * *",
  handler: async (_timer, context) => {
    const result = await new SharePointPaymentQueryProjector(new GraphClient(new ManagedIdentityTokenProvider()), {
      siteId: requiredSetting("M365_SHAREPOINT_SITE_ID"), invoicesList: process.env.M365_INVOICE_REGISTRY_LIST ?? "RegistroFacturas", forecastsList: process.env.M365_PAYMENT_FORECASTS_LIST ?? "PrevisionesPagos",
      reconciliationsList: process.env.M365_RECONCILIATIONS_LIST ?? "Conciliaciones", movementsList: process.env.M365_BANK_MOVEMENTS_LIST ?? "MovimientosBancarios", queryList: process.env.M365_PAYMENT_QUERY_LIST ?? "ConsultaPagosCopilot",
    });
    context.log("Payment query projection completed", await result.run());
  },
});

app.timer("pollInvoiceMailbox", {
  schedule: process.env.INVOICE_MAIL_POLL_SCHEDULE ?? "30 */10 * * * *",
  handler: async (_timer, context) => {
    try {
      if (process.env.INVOICE_PROCESSING_ENABLED?.toLowerCase() !== "true") {
        context.log("Invoice mailbox processing is disabled");
        return;
      }
      const graph = new GraphClient(new ManagedIdentityTokenProvider());
      const siteId = requiredSetting("M365_SHAREPOINT_SITE_ID");
      const recipientRoutingEnabled = process.env.INVOICE_RECIPIENT_ROUTING_ENABLED?.toLowerCase() === "true";
      const cognitiveTokenProvider = new ManagedIdentityTokenProvider("https://cognitiveservices.azure.com/");
      const processor = new AttachmentProcessor({
        classifier: new DocumentIntelligenceDocumentClassifier(requiredSetting("DOCUMENT_INTELLIGENCE_ENDPOINT"), cognitiveTokenProvider),
        extractor: new DocumentIntelligenceInvoiceExtractor(requiredSetting("DOCUMENT_INTELLIGENCE_ENDPOINT"), cognitiveTokenProvider),
        processStore: new SharePointProcessStore(graph, siteId, process.env.M365_INVOICE_PROCESSES_LIST ?? "ProcesosFacturas", process.env.M365_EXCEPTIONS_LIST ?? "Excepciones"),
        documents: new SharePointDocumentRepository(graph, requiredSetting("M365_SHAREPOINT_DRIVE_ID"), process.env.M365_INVOICE_FOLDER ?? "Facturas"),
        registry: new SharePointInvoiceRegistry(graph, siteId, process.env.M365_INVOICE_REGISTRY_LIST ?? "RegistroFacturas"),
        supplierDirectory: new SharePointSupplierDirectory(graph, siteId, process.env.M365_SUPPLIERS_LIST ?? "MaestroProveedores"),
        fiscalDiagnosticOnly: process.env.INVOICE_FISCAL_DIAGNOSTIC_ONLY?.toLowerCase() === "true",
        ...(recipientRoutingEnabled ? {
          recipientDirectory: new SharePointRecipientDirectory(graph, siteId, process.env.M365_RECIPIENTS_LIST ?? "MaestroReceptores"),
          requireRecipientMatch: true,
        } : {}),
      });
      const poller = new SharePointInvoiceMailboxPoller(
        graph,
        requiredSetting("M365_MAILBOX_ADDRESS"),
        requiredSetting("M365_MAIL_FOLDER"),
        processor,
        requiredSetting("INVOICE_PROCESSING_NOT_BEFORE"),
      );
      context.log("Invoice mailbox polling completed", await poller.run());
    } catch (error) {
      context.error("Invoice mailbox polling failed", error);
      throw error;
    }
  },
});
