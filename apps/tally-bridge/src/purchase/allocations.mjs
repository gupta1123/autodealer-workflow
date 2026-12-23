function normalizeLooseName(value) {
  return String(value ?? "").replace(/[\u200b-\u200d\ufeff]/g, "").trim().replace(/\s+/g, " ").toLowerCase();
}

function preserveMasterName(value) {
  const raw = String(value ?? "");
  return raw.trim() ? raw : "";
}

export function toPurchaseMoney(value, label, options = {}) {
  const { allowZero = false, allowNegative = false } = options;
  const cleaned = String(value ?? "").replace(/,/g, "").trim();
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Purchase voucher requires ${label}.`);
  }
  if (!allowZero && parsed === 0) {
    throw new Error(`Purchase voucher requires ${label}.`);
  }
  if (!allowNegative && parsed < 0) {
    throw new Error(`Purchase voucher ${label} cannot be negative.`);
  }
  return parsed;
}

export function toPaise(amount) {
  return Math.round(Number(amount) * 100);
}

/**
 * Single canonical normalizer for Purchase voucher allocations shared across
 * XML emission, live master validation, and post-import readback comparison.
 */
export function normalizePurchaseAllocations(payload) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const rawCharges = Array.isArray(payload?.charges) ? payload.charges : [];
  const rawWithholdings = Array.isArray(payload?.withholdings) ? payload.withholdings : [];
  const ledgers = payload?.ledgers && typeof payload.ledgers === "object" ? payload.ledgers : {};

  const debitChargesSource = rawCharges.length > 0
    ? rawCharges
    : ["cgst", "sgst", "igst", "tcs"]
        .map((key) => (ledgers[key] ? { ...ledgers[key], kind: ledgers[key].kind || key } : null))
        .filter(Boolean);
  const withholdingSource = rawWithholdings.length > 0
    ? rawWithholdings
    : ledgers.tds
      ? [{ ...ledgers.tds, kind: ledgers.tds.kind || "tds" }]
      : [];

  const charges = [];
  for (const entry of debitChargesSource) {
    if (!entry) continue;
    const name = preserveMasterName(entry.name);
    const amount = toPurchaseMoney(entry.amount, "purchase charge amount", {
      allowZero: true,
      allowNegative: true,
    });
    const paise = toPaise(amount);
    if (paise === 0) continue;
    if (!name) {
      throw new Error(`Purchase charge (${entry.kind || "charge"}) has amount ${amount.toFixed(2)} but no ledger name.`);
    }
    charges.push({
      kind: String(entry.kind || "charge"),
      name,
      rate: entry.rate,
      amount: paise / 100,
      paise,
      // Positive charge is a debit (negative in Tally XML); negative charge (discount) is a credit.
      signedTallyPaise: -paise,
    });
  }

  const withholdings = [];
  for (const entry of withholdingSource) {
    if (!entry) continue;
    const name = preserveMasterName(entry.name);
    const rawAmount = toPurchaseMoney(entry.amount, "withholding amount", {
      allowZero: true,
      allowNegative: true,
    });
    const paise = Math.abs(toPaise(rawAmount));
    if (paise === 0) continue;
    if (!name) {
      throw new Error(`Purchase withholding (${entry.kind || "tds"}) has amount ${(paise / 100).toFixed(2)} but no ledger name.`);
    }
    withholdings.push({
      kind: String(entry.kind || "withholding"),
      name,
      rate: entry.rate,
      amount: paise / 100,
      paise,
      // Withholdings credit the TDS payable ledger (positive in Tally XML).
      signedTallyPaise: paise,
    });
  }

  let roundOff = null;
  if (ledgers.roundOff) {
    const name = preserveMasterName(ledgers.roundOff.name);
    const amount = toPurchaseMoney(ledgers.roundOff.amount, "round-off amount", {
      allowZero: true,
      allowNegative: true,
    });
    const paise = toPaise(amount);
    if (paise !== 0) {
      if (!name) {
        throw new Error(`Purchase round-off has amount ${(paise / 100).toFixed(2)} but no ledger name.`);
      }
      roundOff = {
        kind: "round_off",
        name,
        amount: paise / 100,
        paise,
        // Positive round-off increases bill (debit -> negative in Tally); negative round-off reduces bill (credit -> positive).
        signedTallyPaise: -paise,
      };
    }
  }

  return { items, charges, withholdings, roundOff };
}

export function assertBalancedPurchaseAllocations(payload, normalized) {
  const finalPayable = toPurchaseMoney(payload?.finalPayableAmount, "a positive final payable amount");
  const finalPayablePaise = toPaise(finalPayable);
  if (Number(payload?.canonicalVersion || 0) < 2) return finalPayable;

  const itemPaise = normalized.items.reduce(
    (sum, item) => sum + toPaise(toPurchaseMoney(item?.taxableAmount, "a positive item taxable amount")),
    0
  );
  const chargePaise = normalized.charges.reduce((sum, entry) => sum + entry.paise, 0);
  const withholdingPaise = normalized.withholdings.reduce((sum, entry) => sum + entry.paise, 0);
  const roundOffPaise = normalized.roundOff ? normalized.roundOff.paise : 0;
  const balancedPaise = itemPaise + chargePaise - withholdingPaise + roundOffPaise;

  if (balancedPaise !== finalPayablePaise) {
    throw new Error(
      `Approved Purchase voucher is not balanced. Allocations total ${(balancedPaise / 100).toFixed(2)}, but supplier payable is ${(finalPayablePaise / 100).toFixed(2)}.`
    );
  }
  return finalPayablePaise / 100;
}

export function assertNoSupplierRoleCollision(supplierLedgerName, normalized) {
  const supplierIdentity = normalizeLooseName(supplierLedgerName);
  const conflicting = [
    ...normalized.items.map((item) => ({ role: "purchase ledger", name: item?.purchaseLedgerName })),
    ...normalized.charges.map((entry) => ({ role: "charge or tax ledger", name: entry.name })),
    ...normalized.withholdings.map((entry) => ({ role: "withholding ledger", name: entry.name })),
    ...(normalized.roundOff ? [{ role: "round-off ledger", name: normalized.roundOff.name }] : []),
  ].filter((entry) => entry.name && normalizeLooseName(entry.name) === supplierIdentity);

  if (conflicting.length > 0) {
    const roles = Array.from(new Set(conflicting.map((entry) => entry.role)));
    throw new Error(
      `${supplierLedgerName} is selected as both the supplier and ${roles.join(" / ")}. ` +
      "Choose a separate Purchase, tax, deduction, or round-off ledger before posting."
    );
  }
}

export function purchasePayloadMasterNames(payload) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const ledgerNames = [
    payload?.supplierLedgerName,
    ...items.map((item) => item?.purchaseLedgerName),
    ...(Array.isArray(payload?.charges) ? payload.charges.map((entry) => entry?.name) : []),
    ...(Array.isArray(payload?.withholdings) ? payload.withholdings.map((entry) => entry?.name) : []),
    ...Object.values(payload?.ledgers && typeof payload.ledgers === "object" ? payload.ledgers : {})
      .map((entry) => entry?.name),
  ].filter(Boolean);
  const stockItemNames = items.map((item) => item?.stockItemName).filter(Boolean);
  const godownNames = items.map((item) => item?.godownName).filter(Boolean);
  return {
    ledgerNames: Array.from(new Set(ledgerNames.map((name) => String(name).trim()).filter(Boolean))),
    stockItemNames: Array.from(new Set(stockItemNames.map((name) => String(name).trim()).filter(Boolean))),
    godownNames: Array.from(new Set(godownNames.map((name) => String(name).trim()).filter(Boolean))),
  };
}
