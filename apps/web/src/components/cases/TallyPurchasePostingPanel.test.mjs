import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import { canAccess } from "../../../../../packages/shared/src/lib/access.ts";

// Exercise the real catalogue-loading and persistence logic from the extracted hooks.
const controllerSource = await readFile(new URL("./purchase-posting/usePurchasePostingController.ts", import.meta.url), "utf8");
const catalogueSource = await readFile(new URL("./purchase-posting/usePurchaseCatalogue.ts", import.meta.url), "utf8");
const controllerAst = ts.createSourceFile("controller.ts", controllerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const catalogueAst = ts.createSourceFile("catalogue.ts", catalogueSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
let effect, suggestionEffect, persistReview;
const expressions = {};
function visitController(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "persistReview") persistReview = node.getText(controllerAst);
  if (ts.isVariableDeclaration(node) && ["locked", "canApprove", "canOpenConfirmation"].includes(node.name.getText(controllerAst))) {
    expressions[node.name.getText(controllerAst)] = node.initializer.getText(controllerAst);
  }
  ts.forEachChild(node, visitController);
}
function visitCatalogue(node) {
  if (ts.isCallExpression(node) && node.expression.getText(catalogueAst) === "useEffect" && node.arguments[0]?.getText(catalogueAst).includes('operation: "ledger_suggestions"')) {
    suggestionEffect = node.arguments[0].getText(catalogueAst);
  }
  if (ts.isCallExpression(node) && node.expression.getText(catalogueAst) === "useEffect" && node.arguments[0]?.getText(catalogueAst).includes("automaticLiveRefreshRef.current === caseId")) {
    effect = node.arguments[0].getText(catalogueAst);
  }
  ts.forEachChild(node, visitCatalogue);
}
visitController(controllerAst);
visitCatalogue(catalogueAst);
assert(effect, "Catalogue effect must exist.");
const helperDefs = `const CATALOGUE_PAYLOAD = { moduleName: "purchase", persist: false, requestedMasterTypes: ["ledger", "group", "stock_item", "unit", "gst_ledger", "tax_ledger"], includeInventoryLocations: true };
const servedFromCache = (liveMasters) => liveMasters?.validation?.mode === "incremental_alter_id" || liveMasters?.cache?.source === "encrypted_local_agent_incremental";`;
const code = ts.transpileModule(`${helperDefs}\nexports.run = ${effect}`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

test("supplier suggestions wait for validation and only run for an unresolved supplier", () => {
  const script = ts.transpileModule(`exports.run = ${suggestionEffect}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const base = {
    liveMastersReady: true,
    refreshingMasters: false,
    payload: { liveMatchingComplete: true, connection: { masterSnapshotFresh: true, masterSnapshotComplete: true } },
    selectedConnectionId: "pc",
    selectedCompanyName: "company",
    review: { supplierName: "Supplier" },
    supplierLedgerMatch: null,
  };
  for (const [overrides, expected] of [
    [{ refreshingMasters: true }, 0],
    [{ review: { supplierName: "Supplier", supplierLedgerName: "Selected" } }, 0],
    [{ supplierLedgerMatch: { matchType: "direct_match" } }, 0],
    [{ payload: { liveMatchingComplete: false } }, 0],
    [{}, 1],
  ]) {
    let calls = 0;
    const context = { ...base, ...overrides, exports: {}, AbortController, runCashDiscountLiveRequest: () => { calls++; return Promise.resolve({}); } };
    vm.runInNewContext(script, context);
    const cleanup = context.exports.run();
    assert.equal(calls, expected);
    cleanup?.();
  }
});

async function run({ workflow = null, prepare = true, loading = false, error = null, enabled = true, required = enabled, fresh = false, complete = true, approvalRefresh = false } = {}) {
  const calls = [];
  const snapshot = { member: { status: "active", must_change_password: false, modules: ["purchases"] }, role: { archived: false, permissions: prepare ? ["purchases.view", "purchases.prepare"] : ["purchases.view"] } };
  const next = { selectedConnectionId: "kalika-connector", selectedCompanyName: "Kalika Steel", connection: { masterSnapshotFresh: fresh, masterSnapshotComplete: complete, bridgeConnected: true, tallyReachable: true, companyLoaded: true }, review: { supplierName: "Supplier", supplierLedgerName: "" } };
  const noop = () => {};
  const context = {
    exports: {},
    caseId: "new-case",
    approval: { enabled, required, loading, error, workflow, snapshot },
    canAccess,
    automaticLiveRefreshRef: { current: null },
    liveMasterResultRef: { current: null },
    liveMasterOptionsRef: { current: null },
    fullLiveMasterResultRef: { current: null },
    currentReviewRef: { current: null },
    setReadTimes: noop,
    applyPreparedReview: noop,
    load: async () => { calls.push("load-review"); return next; },
    runCashDiscountLiveRequest: async (request) => { calls.push(request.payload.requireFresh ? "validate" : request.operation); return { validation: { mode: "incremental_alter_id" } }; },
    prepareLiveTallyCatalogue: () => ({ compactResult: {}, masterOptions: { ledgers: [{ name: "Supplier ledger" }] } }),
    prepareTallyPurchasePostingFromLive: async () => { calls.push("prepare-catalogue"); return next; },
    withLiveMasterOptions: (value) => value,
    setLiveMastersReady: noop,
    setPayload: noop,
    setReview: noop,
    setSupplierLedgerMatch: noop,
    setLineMasterMatches: noop,
    setSupplierLedgerMatchError: noop,
    setLineMasterMatchError: noop,
    setNotice: noop,
    setRefreshingMasters: noop,
    setError: noop,
  };
  vm.runInNewContext(code, { ...context, AbortController, performance, clearTimeout, setTimeout, invoiceSelectionRevisionRef: { current: 0 }, catalogueAttempt: 3 });
  const cleanup = context.exports.run();
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
  if (approvalRefresh) {
    cleanup?.();
    context.approval.loading = true;
    context.exports.run();
    context.approval.loading = false;
    context.exports.run();
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
  }
  return calls;
}

test("a new case without an approval record loads ledgers and prepares the saved catalogue", async () => {
  assert.deepEqual(await run(), ["load-review", "ledger_masters", "prepare-catalogue", "validate", "prepare-catalogue"]);
});

test("a complete fresh review skips the second connector and preparation round trip", async () => {
  assert.deepEqual(await run({ fresh: true }), ["load-review", "ledger_masters", "prepare-catalogue"]);
  assert((await run({ fresh: true, complete: false })).includes("validate"));
});

test("an existing draft and the legacy workflow still load ledgers", async () => {
  for (const options of [{ workflow: { state: "draft" } }, { enabled: false }]) {
    assert((await run(options)).includes("ledger_masters"));
  }
});

test("direct posting keeps team access but does not lock old submitted purchases", async () => {
  for (const state of ["draft", "awaiting_approval", "approved"]) {
    assert((await run({ required: false, workflow: { state } })).includes("ledger_masters"));
  }
  assert.deepEqual(await run({ required: false, prepare: false }), ["load-review"]);
});

test("direct mode restores confirmation and editing while retaining separate permissions", () => {
  const snapshot = { member: { status: "active", must_change_password: false, modules: ["purchases"] }, role: { archived: false, permissions: ["purchases.prepare", "purchases.post"] } };
  const approval = { enabled: true, required: false, loading: false, error: null, workflow: { state: "awaiting_approval" }, snapshot };
  const context = { approval, canAccess, postingLocked: false, effectivelyReadyForApproval: true, payload: { posting: {} }, hasUnsavedChanges: false, tallyReviewRefreshing: false, connectionReadable: true, selectedMatchesActive: true };
  const evaluate = (name) => vm.runInNewContext(expressions[name], context);
  assert.equal(evaluate("locked"), false);
  assert.equal(evaluate("canApprove"), true);
  approval.required = true;
  assert.equal(evaluate("locked"), true);
  assert.equal(evaluate("canApprove"), false);
  approval.required = false;
  snapshot.role.permissions = ["purchases.prepare"];
  assert.equal(evaluate("canApprove"), false);
  snapshot.role.permissions = ["purchases.post"];
  assert.equal(evaluate("locked"), true);
  snapshot.role.permissions = ["purchases.prepare", "purchases.post"];
  context.postingLocked = true;
  assert.equal(evaluate("locked"), true);
  assert.equal(evaluate("canApprove"), false);
});

test("submitted, approved, posting and posted purchases do not auto-prepare a catalogue", async () => {
  for (const state of ["awaiting_approval", "approved", "posting", "posted"]) {
    assert.deepEqual(await run({ workflow: { state } }), ["load-review"]);
  }
});

test("read-only access and failed approval checks do not start catalogue preparation", async () => {
  assert.deepEqual(await run({ prepare: false }), ["load-review"]);
  assert.deepEqual(await run({ error: "Approval unavailable." }), ["load-review"]);
  assert.deepEqual(await run({ loading: true }), []);
});

test("approval rechecks after Save or autosave do not reload the review or Tally catalogue", async () => {
  assert.deepEqual(await run({ approvalRefresh: true }), ["load-review", "ledger_masters", "prepare-catalogue", "validate", "prepare-catalogue"]);
});

test("an interrupted initial load releases its guard so a replacement can finish", async () => {
  const calls = [];
  let release;
  const deferred = new Promise((resolve) => { release = resolve; });
  const snapshot = { member: { status: "active", must_change_password: false, modules: ["purchases"] }, role: { archived: false, permissions: ["purchases.prepare"] } };
  const context = {
    exports: {},
    caseId: "new-case",
    approval: { enabled: true, required: true, loading: false, error: null, workflow: null, snapshot },
    canAccess,
    automaticLiveRefreshRef: { current: null },
    currentReviewRef: { current: null },
    setLiveMastersReady: () => {},
    load: async () => { calls.push("load-review"); return deferred; },
  };
  vm.runInNewContext(code, { ...context, AbortController, performance, clearTimeout, setTimeout, invoiceSelectionRevisionRef: { current: 0 }, catalogueAttempt: 3 });
  const cleanup = context.exports.run();
  assert.equal(context.automaticLiveRefreshRef.current, "new-case");
  cleanup();
  assert.equal(context.automaticLiveRefreshRef.current, null);
  context.exports.run();
  assert.deepEqual(calls, ["load-review", "load-review"]);
  release(null);
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
});

test("a pending save keeps later picks on screen and permits preview without final approval", async () => {
  let complete;
  const first = { supplierLedgerName: "A" };
  const latest = { supplierLedgerName: "B" };
  const saved = { review: first, posting: { caseId: "case", revision: 1, connectionId: "pc", companyName: "company" } };
  const noop = () => {};
  const ctx = {
    exports: {},
    caseId: "case",
    selectedConnectionId: "pc",
    selectedCompanyName: "company",
    locked: false,
    saveInFlight: { current: false },
    discreteEdit: { current: true },
    savedReviewRef: { current: null },
    currentReviewRef: { current: first },
    autoSaveFailedReviewRef: { current: null },
    editedFields: { current: new Set(["supplierLedgerName"]) },
    setSaving: noop,
    setError: noop,
    setSaveConflict: noop,
    setSelectedConnectionId: noop,
    setSelectedCompanyName: noop,
    setConnectionDirty: noop,
    setDirty: noop,
    setNotice: noop,
    setPayload: noop,
    setReview: () => assert.fail("Stale save replaced the newer selection"),
    withSelectedLiveMasters: noop,
    withLiveMasterOptions: (x) => x,
    liveMasterResultRef: {},
    liveMasterOptionsRef: {},
    payload: saved,
    connectionDirty: false,
    approval: { required: false, enabled: false },
    saveTallyPurchasePosting: () => new Promise((resolve) => { complete = resolve; }),
    hasUnsavedChanges: true,
    canSave: true,
    postingLocked: false,
    effectivelyReadyForApproval: true,
    tallyReviewRefreshing: false,
    connectionReadable: true,
    selectedMatchesActive: true,
  };
  vm.runInNewContext(
    ts.transpileModule(persistReview + ";exports.save=persistReview", {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText,
    ctx
  );
  const pending = ctx.exports.save(first);
  ctx.currentReviewRef.current = latest;
  await ctx.exports.save(latest);
  ctx.canApprove = vm.runInNewContext(expressions.canApprove, ctx);
  assert.equal(ctx.canApprove, false);
  assert.equal(vm.runInNewContext(expressions.canOpenConfirmation, ctx), true);
  complete(saved);
  await pending;
  assert.equal(ctx.saveInFlight.current, false);
  assert.equal(ctx.currentReviewRef.current, latest);
});
