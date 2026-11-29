import assert from "node:assert/strict";
import test from "node:test";
import { GraphClient } from "./graph-client.ts";
import { SharePointPaymentQueryProjector } from "./payment-query-projector.ts";

test("excludes invoices marked as non-payable and removes their stale payment row", async () => {
  const calls: Array<{ path: string; method?: string }> = [];
  const client = new GraphClient({ getAccessToken: async () => "token" }, async (url, init) => {
    const path = new URL(url).pathname + new URL(url).search;
    calls.push({ path, method: init?.method });
    if (path.includes("/lists?$select")) return Response.json({ value: ["RegistroFacturas", "PrevisionesPagos", "Conciliaciones", "MovimientosBancarios", "ConsultaPagosCopilot"].map((displayName) => ({ id: displayName, displayName })) });
    if (path.includes("RegistroFacturas/items?%24expand")) return Response.json({ value: [{ id: "invoice", fields: { ProcessId: "invoice-1", Proveedor: "EMAS", NumeroFactura: "F26", ExcluirDePagos: true } }] });
    if (path.includes("PrevisionesPagos/items?%24expand") || path.includes("Conciliaciones/items?%24expand") || path.includes("MovimientosBancarios/items?%24expand")) return Response.json({ value: [] });
    if (path.includes("ConsultaPagosCopilot/items?%24expand")) return Response.json({ value: [{ id: "stale", fields: { ConsultaId: "invoice:invoice-1" } }] });
    if (path.endsWith("ConsultaPagosCopilot/items/stale") && init?.method === "DELETE") return new Response(null, { status: 204 });
    throw new Error(`Unexpected ${path}`);
  });
  const result = await new SharePointPaymentQueryProjector(client, { siteId: "site", invoicesList: "RegistroFacturas", forecastsList: "PrevisionesPagos", reconciliationsList: "Conciliaciones", movementsList: "MovimientosBancarios", queryList: "ConsultaPagosCopilot" }).run();
  assert.deepEqual(result, { projected: 0 });
  assert.ok(calls.some((call) => call.method === "DELETE" && call.path.endsWith("ConsultaPagosCopilot/items/stale")));
});

test("projects presentation amounts in euros alongside minor-unit storage", async () => {
  const writes: Array<Record<string, unknown>> = [];
  const client = new GraphClient({ getAccessToken: async () => "token" }, async (url, init) => {
    const path = new URL(url).pathname + new URL(url).search;
    if (path.includes("/lists?$select")) return Response.json({ value: ["RegistroFacturas", "PrevisionesPagos", "Conciliaciones", "MovimientosBancarios", "ConsultaPagosCopilot"].map((displayName) => ({ id: displayName, displayName })) });
    if (path.includes("RegistroFacturas/items?%24expand")) return Response.json({ value: [{ id: "invoice", fields: { ProcessId: "invoice-1", Proveedor: "EMAS", NumeroFactura: "F26", Total: 79.86, Moneda: "EUR" } }] });
    if (path.includes("PrevisionesPagos/items?%24expand")) return Response.json({ value: [{ id: "forecast", fields: { PrevisionId: "PREV-1", Proveedor: "EMAS", NumeroFactura: "F26", ImportePagoPrevistoMenor: 7986, Estado: "Programado" } }] });
    if (path.includes("Conciliaciones/items?%24expand") || path.includes("MovimientosBancarios/items?%24expand") || path.includes("ConsultaPagosCopilot/items?%24expand")) return Response.json({ value: [] });
    if (path.endsWith("ConsultaPagosCopilot/items") && init?.method === "POST") { writes.push((JSON.parse(String(init.body)) as { fields: Record<string, unknown> }).fields); return Response.json({ id: "query" }, { status: 201 }); }
    throw new Error(`Unexpected ${path}`);
  });
  await new SharePointPaymentQueryProjector(client, { siteId: "site", invoicesList: "RegistroFacturas", forecastsList: "PrevisionesPagos", reconciliationsList: "Conciliaciones", movementsList: "MovimientosBancarios", queryList: "ConsultaPagosCopilot" }).run();
  assert.equal(writes[0].ImporteFacturaMenor, 7986);
  assert.equal(writes[0].ImporteFacturaPresentacion, "79,86 EUR");
  assert.equal(writes[0].ImportePagoPrevistoMenor, 7986);
  assert.equal(writes[0].ImportePagoPrevistoPresentacion, "79,86 EUR");
  assert.equal(writes[0].ImportePendientePresentacion, "79,86 EUR");
});

test("clears a stale planned payment date when its forecast becomes pending", async () => {
  let update: Record<string, unknown> | undefined;
  const client = new GraphClient({ getAccessToken: async () => "token" }, async (url, init) => {
    const path = new URL(url).pathname + new URL(url).search;
    if (path.includes("/lists?$select")) return Response.json({ value: ["RegistroFacturas", "PrevisionesPagos", "Conciliaciones", "MovimientosBancarios", "ConsultaPagosCopilot"].map((displayName) => ({ id: displayName, displayName })) });
    if (path.includes("RegistroFacturas/items?%24expand")) return Response.json({ value: [{ id: "invoice", fields: { ProcessId: "invoice-1", Proveedor: "ENDESA", NumeroFactura: "ENDESA-2026-4001", Total: 145.2, Moneda: "EUR" } }] });
    if (path.includes("PrevisionesPagos/items?%24expand")) return Response.json({ value: [{ id: "forecast", fields: { PrevisionId: "PREV-2", Proveedor: "ENDESA", NumeroFactura: "ENDESA-2026-4001", ImportePagoPrevistoMenor: 14520, Estado: "Pendiente" } }] });
    if (path.includes("Conciliaciones/items?%24expand") || path.includes("MovimientosBancarios/items?%24expand")) return Response.json({ value: [] });
    if (path.includes("ConsultaPagosCopilot/items?%24expand")) return Response.json({ value: [{ id: "query", fields: { ConsultaId: "invoice:invoice-1", FechaPagoPrevista: "2026-09-29T07:00:00Z" } }] });
    if (path.endsWith("ConsultaPagosCopilot/items/query/fields") && init?.method === "PATCH") { update = JSON.parse(String(init.body)) as Record<string, unknown>; return new Response(null, { status: 204 }); }
    throw new Error(`Unexpected ${path}`);
  });
  await new SharePointPaymentQueryProjector(client, { siteId: "site", invoicesList: "RegistroFacturas", forecastsList: "PrevisionesPagos", reconciliationsList: "Conciliaciones", movementsList: "MovimientosBancarios", queryList: "ConsultaPagosCopilot" }).run();
  assert.equal(update?.FechaPagoPrevista, null);
  assert.equal(update?.EstadoPago, "Pendiente");
  assert.equal(update?.ImportePagoPrevistoPresentacion, "145,20 EUR");
});

test("projects a negative invoice as a negative credit balance", async () => {
  const writes: Array<Record<string, unknown>> = [];
  const client = new GraphClient({ getAccessToken: async () => "token" }, async (url, init) => {
    const path = new URL(url).pathname + new URL(url).search;
    if (path.includes("/lists?$select")) return Response.json({ value: ["RegistroFacturas", "PrevisionesPagos", "Conciliaciones", "MovimientosBancarios", "ConsultaPagosCopilot"].map((displayName) => ({ id: displayName, displayName })) });
    if (path.includes("RegistroFacturas/items?%24expand")) return Response.json({ value: [{ id: "credit", fields: { ProcessId: "credit-1", Proveedor: "ACME", NumeroFactura: "C-1", Total: -358.09, Moneda: "EUR" } }] });
    if (path.includes("PrevisionesPagos/items?%24expand") || path.includes("Conciliaciones/items?%24expand") || path.includes("MovimientosBancarios/items?%24expand") || path.includes("ConsultaPagosCopilot/items?%24expand")) return Response.json({ value: [] });
    if (path.endsWith("ConsultaPagosCopilot/items") && init?.method === "POST") { writes.push((JSON.parse(String(init.body)) as { fields: Record<string, unknown> }).fields); return Response.json({ id: "credit-query" }, { status: 201 }); }
    throw new Error(`Unexpected ${path}`);
  });
  await new SharePointPaymentQueryProjector(client, { siteId: "site", invoicesList: "RegistroFacturas", forecastsList: "PrevisionesPagos", reconciliationsList: "Conciliaciones", movementsList: "MovimientosBancarios", queryList: "ConsultaPagosCopilot" }).run();
  assert.equal(writes[0].ImporteFacturaMenor, -35809);
  assert.equal(writes[0].ImportePendienteMenor, -35809);
  assert.equal(writes[0].ImportePendientePresentacion, "-358,09 EUR");
  assert.equal(writes[0].EstadoPago, "Pendiente");
});
