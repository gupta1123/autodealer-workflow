import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPurchaseVoucherXml,
  purchaseVoucherReadbackComparison,
  verifyPurchaseVoucherInTally,
} from "../bridge.mjs";
import { normalizePurchaseAllocations } from "./allocations.mjs";
import { parseTallyQuantityString } from "./readback.mjs";
import { safeDocumentPathSegment, sharedPurchaseDocumentFileName } from "./document-storage.mjs";
import { purchaseProposedVoucherNumber } from "./voucher-xml.mjs";

function basePayload(overrides = {}) {
  return {
    canonicalVersion: 2,
    companyName: "Kalika Steel Alloys Pvt Ltd",
    voucherType: "Purchase",
    voucherDate: "2026-11-30",
    supplierInvoiceDate: "2026-11-30",
    supplierInvoiceNumber: "1558/2026-27",
    supplierLedgerName: "Smelter AB Bros LLP",
    finalPayableAmount: "118000.00",
    items: [
      {
        lineId: "line-1",
        stockItemName: "M S Scrap & Sponge Iron",
        purchaseLedgerName: "M.S. Scrap Purchase",
        description: "MS Scrap",
        hsn: "72044900",
        quantity: "2.500",
        unit: "MTS",
        rate: "40000",
        taxableAmount: "100000.00",
        taxRate: "18",
      },
    ],
    charges: [
      { kind: "cgst", name: "Input ITC CGST 9%", rate: "9", amount: "9000.00" },
      { kind: "sgst", name: "Input ITC SGST 9%", rate: "9", amount: "9000.00" },
    ],
    withholdings: [],
    ledgers: {},
    narration: "MH20AB1234 HSN: 72044900",
    ...overrides,
  };
}

test("XML roundtrip parses .LIST-wrapped Attach Documents UDFForLinkDocumentFile and fetches DocAttachDetail.*", async () => {
  const payload = basePayload({
    sourceDocumentFolder: "\\\\AccountsServer\\Invoices\\Kalika",
    sourceDocumentPath: "\\\\AccountsServer\\Invoices\\Kalika\\Smelter AB Bros LLP 1558-2026-27.pdf",
    sourceDocumentName: "Smelter AB Bros LLP 1558-2026-27.pdf",
    sourceDocumentSha256: "ABCDEF1234567890",
    sourceDocumentId: "doc-1558",
  });

  let capturedFetch = "";
  const exportCollection = async (_url, req) => {
    capturedFetch = req.fetchFields;
    return `
      <ENVELOPE><BODY><DATA><COLLECTION>
        <VOUCHER VCHTYPE="Purchase">
          <DATE>20261130</DATE>
          <REFERENCEDATE>20261130</REFERENCEDATE>
          <VOUCHERTYPENAME>Purchase</VOUCHERTYPENAME>
          <VOUCHERNUMBER>1558/2026-27/30.11.26</VOUCHERNUMBER>
          <REFERENCE>1558/2026-27</REFERENCE>
          <PARTYLEDGERNAME>Smelter AB Bros LLP</PARTYLEDGERNAME>
          <MASTERID>1047754</MASTERID>
          <GUID>guid-1558</GUID>
          <ISCANCELLED>No</ISCANCELLED>
          <ISOPTIONAL>No</ISOPTIONAL>
          <NARRATION>MH20AB1234 HSN: 72044900</NARRATION>
          <UDF:DOCATTACHDETAIL.LIST DESC="\`DocAttachDetail\`" INDEX="21000">
            <UDF:UDFFORLINKDOCUMENTFILE.LIST DESC="\`UDFForLinkDocumentFile\`" ISLIST="YES" TYPE="String" INDEX="2697">
              <UDF:UDFFORLINKDOCUMENTFILE DESC="\`UDFForLinkDocumentFile\`">\\\\AccountsServer\\Invoices\\Kalika\\Smelter AB Bros LLP 1558-2026-27.pdf</UDF:UDFFORLINKDOCUMENTFILE>
            </UDF:UDFFORLINKDOCUMENTFILE.LIST>
          </UDF:DOCATTACHDETAIL.LIST>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>Smelter AB Bros LLP</LEDGERNAME>
            <AMOUNT>118000.00</AMOUNT>
            <BILLALLOCATIONS.LIST>
              <NAME>1558/2026-27</NAME>
              <BILLTYPE>New Ref</BILLTYPE>
              <BILLDATE>20261130</BILLDATE>
              <AMOUNT>118000.00</AMOUNT>
            </BILLALLOCATIONS.LIST>
          </ALLLEDGERENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST><LEDGERNAME>M.S. Scrap Purchase</LEDGERNAME><AMOUNT>-100000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST><LEDGERNAME>Input ITC CGST 9%</LEDGERNAME><AMOUNT>-9000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST><LEDGERNAME>Input ITC SGST 9%</LEDGERNAME><AMOUNT>-9000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
          <ALLINVENTORYENTRIES.LIST>
            <STOCKITEMNAME>M S Scrap &amp; Sponge Iron</STOCKITEMNAME>
            <GSTHSNNAME>72044900</GSTHSNNAME>
            <RATE>40000/MTS</RATE>
            <AMOUNT>-100000.00</AMOUNT>
            <BILLEDQTY>2.500 MTS</BILLEDQTY>
            <ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>M.S. Scrap Purchase</LEDGERNAME><AMOUNT>-100000.00</AMOUNT></ACCOUNTINGALLOCATIONS.LIST>
          </ALLINVENTORYENTRIES.LIST>
        </VOUCHER>
      </COLLECTION></DATA></BODY></ENVELOPE>
    `;
  };

  const verified = await verifyPurchaseVoucherInTally(
    { tallyUrl: "http://localhost:9000", companyName: payload.companyName },
    payload,
    {},
    { exportCollection }
  );

  assert.match(capturedFetch, /DocAttachDetail\.\*/);
  assert.match(capturedFetch, /DocAttachDetail\.UDFForLinkDocumentFile/);
  assert.equal(verified.result.verificationStatus, "verified", JSON.stringify(verified.result.differences));
  assert.equal(verified.result.voucher.linkDocumentPath, payload.sourceDocumentPath);
});

test("verifyPurchaseVoucherInTally filters out cancelled Purchase vouchers on the same day", async () => {
  const payload = basePayload();
  const exportCollection = async () => `
    <ENVELOPE><BODY><DATA><COLLECTION>
      <VOUCHER VCHTYPE="Purchase">
        <DATE>20261130</DATE><VOUCHERTYPENAME>Purchase</VOUCHERTYPENAME>
        <REFERENCE>1558/2026-27</REFERENCE><PARTYLEDGERNAME>Smelter AB Bros LLP</PARTYLEDGERNAME>
        <MASTERID>999</MASTERID><ISCANCELLED>Yes</ISCANCELLED>
      </VOUCHER>
    </COLLECTION></DATA></BODY></ENVELOPE>
  `;
  const verified = await verifyPurchaseVoucherInTally(
    { tallyUrl: "http://localhost:9000", companyName: payload.companyName },
    payload,
    {},
    { exportCollection }
  );
  assert.equal(verified.result.verificationStatus, "missing");
});

test("buildPurchaseVoucherXml escapes special XML chars in RATE unit and guards invalid transportDocumentDate", () => {
  const payload = basePayload({
    items: [{
      ...basePayload().items[0],
      unit: "M&T<1>",
    }],
    ewayBill: {
      number: "1234 5678 9012",
      date: "2026-11-30",
      transportDocumentDate: "N/A",
    },
  });
  const xml = buildPurchaseVoucherXml(payload, payload.companyName);
  assert.match(xml, /<RATE>40000\/M&amp;T&lt;1&gt;<\/RATE>/);
  assert.doesNotMatch(xml, /<DOCUMENTDATE>/);
  assert.doesNotMatch(xml, /<BILLOFLADINGDATE>/);
  assert.match(xml, /<BILLNUMBER>123456789012<\/BILLNUMBER>/);
});

test("verifyPurchaseVoucherInTally roundtrips TallyPrime e-way DOCUMENTNUMBER inside TRANSPORTDETAILS.LIST", async () => {
  const payload = basePayload({
    ewayBill: {
      number: "292346614722",
      date: "2026-11-30",
      transporterName: "M.P. MAHARASHTRA ROADLINES",
      transportDocumentNumber: "1209",
      vehicleNumber: "MH18BG2589",
    },
  });
  let capturedFetch = "";
  const exportCollection = async (_url, opts) => {
    capturedFetch = opts.fetchFields || "";
    return `
      <ENVELOPE><BODY><DATA><COLLECTION>
        <VOUCHER VCHTYPE="Purchase">
          <DATE>20261130</DATE><REFERENCEDATE>20261130</REFERENCEDATE><VOUCHERTYPENAME>Purchase</VOUCHERTYPENAME>
          <VOUCHERNUMBER>1558/2026-27/30.11.26</VOUCHERNUMBER>
          <REFERENCE>1558/2026-27</REFERENCE><PARTYLEDGERNAME>Smelter AB Bros LLP</PARTYLEDGERNAME>
          <MASTERID>999</MASTERID><GUID>guid-999</GUID><ISCANCELLED>No</ISCANCELLED><ISOPTIONAL>No</ISOPTIONAL>
          <EWAYBILLDETAILS.LIST>
            <BILLNUMBER>292346614722</BILLNUMBER><BILLDATE>20261130</BILLDATE>
            <TRANSPORTDETAILS.LIST>
              <TRANSPORTERNAME>M.P. MAHARASHTRA ROADLINES</TRANSPORTERNAME>
              <DOCUMENTNUMBER>1209</DOCUMENTNUMBER>
              <VEHICLENUMBER>MH18BG2589</VEHICLENUMBER>
            </TRANSPORTDETAILS.LIST>
          </EWAYBILLDETAILS.LIST>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>Smelter AB Bros LLP</LEDGERNAME><AMOUNT>118000.00</AMOUNT>
            <BILLALLOCATIONS.LIST><NAME>1558/2026-27</NAME><BILLTYPE>New Ref</BILLTYPE><BILLDATE>20261130</BILLDATE><AMOUNT>118000.00</AMOUNT></BILLALLOCATIONS.LIST>
          </ALLLEDGERENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST><LEDGERNAME>M.S. Scrap Purchase</LEDGERNAME><AMOUNT>-100000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST><LEDGERNAME>Input ITC CGST 9%</LEDGERNAME><AMOUNT>-9000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST><LEDGERNAME>Input ITC SGST 9%</LEDGERNAME><AMOUNT>-9000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
          <ALLINVENTORYENTRIES.LIST>
            <STOCKITEMNAME>M S Scrap &amp; Sponge Iron</STOCKITEMNAME><GSTHSNNAME>72044900</GSTHSNNAME>
            <BILLEDQTY>2.500 MTS</BILLEDQTY><RATE>40000/MTS</RATE><AMOUNT>-100000.00</AMOUNT>
            <ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>M.S. Scrap Purchase</LEDGERNAME><AMOUNT>-100000.00</AMOUNT></ACCOUNTINGALLOCATIONS.LIST>
          </ALLINVENTORYENTRIES.LIST>
          <UDF:DOCATTACHDETAIL.LIST><UDF:UDFFORLINKDOCUMENTFILE.LIST><UDF:UDFFORLINKDOCUMENTFILE>Z:\\Purchase\\Smelter 1558.pdf</UDF:UDFFORLINKDOCUMENTFILE></UDF:UDFFORLINKDOCUMENTFILE.LIST></UDF:DOCATTACHDETAIL.LIST>
        </VOUCHER>
      </COLLECTION></DATA></BODY></ENVELOPE>
    `;
  };
  const verified = await verifyPurchaseVoucherInTally(
    { tallyUrl: "http://localhost:9000", companyName: payload.companyName },
    payload,
    {},
    { exportCollection }
  );
  assert.match(capturedFetch, /EWayBillDetails\.TransportDetails\.DocumentNumber/);
  assert.equal(verified.result.verificationStatus, "verified", JSON.stringify(verified.result.differences));
  assert.equal(verified.result.voucher.ewayBills[0].transport[0].transportDocumentNumber, "1209");
});

test("parseTallyQuantityString handles Tally alternate and compound unit formats", () => {
  assert.deepEqual(parseTallyQuantityString("10.500 MTS = 10,500 KGS"), { value: 10.5, unit: "mts" });
  assert.deepEqual(parseTallyQuantityString("10-500 MTS"), { value: 10.5, unit: "mts" });
  assert.deepEqual(parseTallyQuantityString("24.150 MTS"), { value: 24.15, unit: "mts" });
});

test("readback matches duplicate stock items with different rates/quantities in reverse order and formatted e-way number", () => {
  const payload = basePayload({
    finalPayableAmount: "236000.00",
    items: [
      { ...basePayload().items[0], lineId: "l1", quantity: "2.000", rate: "40000", taxableAmount: "80000.00" },
      { ...basePayload().items[0], lineId: "l2", quantity: "3.000", rate: "40000", taxableAmount: "120000.00" },
    ],
    charges: [
      { kind: "cgst", name: "Input ITC CGST 9%", rate: "9", amount: "18000.00" },
      { kind: "sgst", name: "Input ITC SGST 9%", rate: "9", amount: "18000.00" },
    ],
    ewayBill: { number: "1234 5678 9012", date: "2026-11-30" },
  });
  const voucher = {
    date: "20261130",
    referenceDate: "20261130",
    reference: "1558/2026-27",
    partyLedgerName: "Smelter AB Bros LLP",
    narration: "MH20AB1234 HSN: 72044900",
    ewayBills: [{ number: "123456789012", date: "20261130", transport: [] }],
    billAllocations: [{ referenceName: "1558/2026-27", billType: "New Ref", billDate: "20261130", amount: 236000 }],
    ledgerEntries: [
      { ledgerName: "Smelter AB Bros LLP", amount: 236000 },
      { ledgerName: "M.S. Scrap Purchase", amount: -200000 },
      { ledgerName: "Input ITC CGST 9%", amount: -18000 },
      { ledgerName: "Input ITC SGST 9%", amount: -18000 },
    ],
    // Returned in reversed order compared to payload.items
    inventoryEntries: [
      { stockItemName: "M S Scrap & Sponge Iron", purchaseLedgerName: "M.S. Scrap Purchase", hsn: "72044900", quantity: "3.000 MTS = 3,000 KGS", rate: "40000/MTS", signedAmount: -120000, amount: 120000 },
      { stockItemName: "M S Scrap & Sponge Iron", purchaseLedgerName: "M.S. Scrap Purchase", hsn: "72044900", quantity: "2.000 MTS = 2,000 KGS", rate: "40000/MTS", signedAmount: -80000, amount: 80000 },
    ],
  };
  const diffs = purchaseVoucherReadbackComparison(voucher, payload);
  assert.deepEqual(diffs, []);
});

test("purchaseProposedVoucherNumber appends /DD.MM.YY cleanly and normalizePurchaseAllocations rejects nameless charges", () => {
  const num = purchaseProposedVoucherNumber(
    { supplierInvoiceNumber: "INV-42", supplierInvoiceDate: "2026-11-30" },
    { normalizeTallyDate: (v) => v }
  );
  assert.equal(num, "INV-42/30.11.26");

  assert.throws(
    () => normalizePurchaseAllocations(basePayload({ charges: [{ kind: "freight", name: "", amount: "500.00" }] })),
    /no ledger name/i
  );
});

test("safeDocumentPathSegment strips trailing dots after slicing and blocks reserved Windows names", () => {
  assert.equal(safeDocumentPathSegment("CON", "fallback"), "fallback");
  assert.equal(safeDocumentPathSegment("A".repeat(99) + ".B", "fallback", 100), "A".repeat(99));
  assert.equal(sharedPurchaseDocumentFileName({ supplierLedgerName: "Abc Pvt.", supplierInvoiceNumber: "1/2" }), "Abc Pvt. 1-2.pdf");
});
