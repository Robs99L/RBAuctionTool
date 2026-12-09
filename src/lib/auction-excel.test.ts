import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";

import {
  createAuctionImportTemplate,
  parseAuctionImport,
} from "./auction-excel";

describe("auction Excel import", () => {
  it("creates a template that imports populated event rows with defaults", async () => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await createAuctionImportTemplate());
    const sheet = workbook.getWorksheet("Events");
    expect(sheet).toBeDefined();
    sheet!.getCell("A2").value = "Imported event";
    sheet!.getCell("B2").value = "Created from Excel";

    const buffer = await workbook.xlsx.writeBuffer();
    const result = await parseAuctionImport(new Uint8Array(buffer));
    expect(result).toEqual({
      ok: true,
      auctions: [{
        title: "Imported event",
        description: "Created from Excel",
        hosts: "",
        image_url: null,
        starting_price: 0,
        minimum_increment: 1,
        maximum_bid_difference: null,
        winner_count: 1,
        timer_duration_seconds: 120,
        currency: "EUR",
        status: "upcoming",
      }],
    });
  });

  it("imports hosts separately from the event description", async () => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await createAuctionImportTemplate());
    const sheet = workbook.getWorksheet("Events")!;
    expect(sheet.getCell("J1").value).toBe("Hosts (optional)");
    expect(sheet.autoFilter).toEqual("A1:J1");
    expect(workbook.getWorksheet("Beispiel")!.getCell("J2").value).toBe("Anna Müller; Max Schmidt");
    sheet.getCell("A2").value = "Dinner";
    sheet.getCell("B2").value = "Dinner für zwei";
    sheet.getCell("J2").value = "  Anna Müller; Max Schmidt  ";
    sheet.getCell("A3").value = "Workshop";
    sheet.getCell("J3").value = "Anna Müller";

    const result = await parseAuctionImport(new Uint8Array(await workbook.xlsx.writeBuffer()));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.auctions.map(({ description, hosts }) => ({ description, hosts }))).toEqual([
      { description: "Dinner für zwei", hosts: "Anna Müller; Max Schmidt" },
      { description: "", hosts: "Anna Müller" },
    ]);
  });

  it("still imports older templates without a hosts column", async () => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await createAuctionImportTemplate());
    const sheet = workbook.getWorksheet("Events")!;
    sheet.getCell("J1").value = null;
    sheet.getCell("A2").value = "Legacy event";
    sheet.getCell("B2").value = "Existing description";

    const result = await parseAuctionImport(new Uint8Array(await workbook.xlsx.writeBuffer()));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.auctions[0].description).toBe("Existing description");
  });

  it.each([
    ["", "x".repeat(501), "Hosts must not exceed 500 characters."],
    ["x".repeat(4001), "Anna", "Description must not exceed 4,000 characters."],
  ])("rejects hosts that exceed the import limits", async (description, hosts, error) => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await createAuctionImportTemplate());
    const sheet = workbook.getWorksheet("Events")!;
    sheet.getCell("A2").value = "Invalid event";
    sheet.getCell("B2").value = description;
    sheet.getCell("J2").value = hosts;

    const result = await parseAuctionImport(new Uint8Array(await workbook.xlsx.writeBuffer()));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.rowErrors?.[0]).toContain(error);
  });

  it("reports spreadsheet row numbers without returning partial data", async () => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await createAuctionImportTemplate());
    const sheet = workbook.getWorksheet("Events")!;
    sheet.getCell("A2").value = "Broken event";
    sheet.getCell("E2").value = 10;
    sheet.getCell("F2").value = 5;

    const result = await parseAuctionImport(new Uint8Array(await workbook.xlsx.writeBuffer()));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.rowErrors?.[0]).toContain("Row 2:");
  });
});
