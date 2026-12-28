import ExcelJS from 'exceljs';

/**
 * .xlsx read/write. Runs entirely on the server with a bundled library: no internet access or
 * CDN is needed, so it works on closed networks.
 */

export interface ExcelColumn {
  key: string;
  header: string;
  width?: number;
  /** Import: the sheet must have this column. */
  required?: boolean;
}

export interface ExcelRow {
  /** Row number as shown in Excel, for error messages. */
  rowNumber: number;
  values: Record<string, string>;
}

export const MAX_IMPORT_ROWS = 5000;

export class ExcelFormatError extends Error {}

export async function buildWorkbook(
  sheetName: string,
  columns: ExcelColumn[],
  rows: Array<Record<string, unknown>>,
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName, { views: [{ state: 'frozen', ySplit: 1 }] });
  // "@" = text format, so NRP keeps leading zeros and long numbers are not rounded
  sheet.columns = columns.map((c) => ({
    header: c.header,
    key: c.key,
    width: c.width ?? 20,
    style: { numFmt: '@' },
  }));
  for (const row of rows) sheet.addRow(row);
  sheet.getRow(1).font = { bold: true };
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

function cellText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    // Refuse to guess digits Excel already lost (NRP typed as a number beyond 15 digits)
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) return 'ANGKA_TERLALU_PANJANG';
    return String(value);
  }
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if ('richText' in value) return value.richText.map((part) => part.text).join('');
    if ('result' in value) return cellText(value.result as ExcelJS.CellValue);
    if ('text' in value) return cellText(value.text as ExcelJS.CellValue);
    return '';
  }
  return String(value);
}

const normalize = (header: string) => header.replace(/\*/g, '').trim().toLowerCase();

export async function parseWorkbook(buffer: Buffer, columns: ExcelColumn[]): Promise<ExcelRow[]> {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as any);
  } catch {
    throw new ExcelFormatError('File tidak bisa dibaca. Gunakan file .xlsx (Excel).');
  }
  const sheet = workbook.worksheets[0];
  if (!sheet || sheet.rowCount < 1) throw new ExcelFormatError('File Excel kosong.');

  const positions = new Map<string, number>();
  sheet.getRow(1).eachCell((cell, col) => {
    positions.set(normalize(cellText(cell.value)), col);
  });

  const missing = columns.filter((c) => c.required && !positions.has(normalize(c.header)));
  if (missing.length > 0) {
    throw new ExcelFormatError(
      `Kolom wajib tidak ditemukan: ${missing.map((c) => c.header).join(', ')}. Unduh template sebagai contoh.`,
    );
  }

  const rows: ExcelRow[] = [];
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const values: Record<string, string> = {};
    for (const column of columns) {
      const col = positions.get(normalize(column.header));
      values[column.key] = col ? cellText(row.getCell(col).value).trim() : '';
    }
    if (Object.values(values).some((v) => v !== '')) rows.push({ rowNumber, values });
  });

  if (rows.length === 0) throw new ExcelFormatError('Tidak ada baris data di bawah judul kolom.');
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new ExcelFormatError(`Maksimal ${MAX_IMPORT_ROWS} baris per import.`);
  }
  return rows;
}
