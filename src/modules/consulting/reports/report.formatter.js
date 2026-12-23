'use strict';

/**
 * Streaming report formatters (XLSX, PDF, CSV) with formula-injection protection.
 *
 * - Never writes exports to disk or any public folder; streams directly to HTTP response.
 * - Prefixes string values starting with =, +, -, @, tab, or CR with a leading apostrophe (')
 *   in XLSX and CSV cells to mitigate spreadsheet formula injection (CWE-1236).
 */

const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');

const FORMULA_PREFIX = /^[=+\-@\t\r]/;

function sanitizeSpreadsheetValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? value : '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  const str = String(value);
  return FORMULA_PREFIX.test(str) ? `'${str}` : str;
}

function escapeCsvCell(value) {
  const safe = sanitizeSpreadsheetValue(value);
  const str = String(safe);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function setAttachmentHeaders(res, { contentType, filename, exportMeta = null }) {
  const headers = {
    'Content-Type': contentType,
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  };
  if (exportMeta) {
    headers['X-Export-Truncated'] = exportMeta.truncated ? 'true' : 'false';
    headers['X-Export-Limit'] = String(exportMeta.limit);
  }
  res.set(headers);
}

async function streamCsv(res, { type, columns, rows, exportMeta = null }) {
  setAttachmentHeaders(res, {
    contentType: 'text/csv; charset=utf-8',
    filename: `${type}-report.csv`,
    exportMeta,
  });
  res.write(`${columns.map((c) => escapeCsvCell(c.label)).join(',')}\r\n`);
  for (const row of rows) {
    res.write(`${columns.map((c) => escapeCsvCell(row[c.key])).join(',')}\r\n`);
  }
  res.end();
}

async function streamXlsx(res, { type, title, columns, rows, meta, exportMeta = null }) {
  setAttachmentHeaders(res, {
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    filename: `${type}-report.xlsx`,
    exportMeta,
  });

  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: res,
    useStyles: true,
    useSharedStrings: false,
  });

  const sheet = workbook.addWorksheet(title.slice(0, 31));
  sheet.columns = columns.map((c) => ({
    header: c.label,
    key: c.key,
    width: c.width || 22,
  }));

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true };
  headerRow.commit();

  for (const row of rows) {
    const values = {};
    for (const c of columns) {
      values[c.key] = sanitizeSpreadsheetValue(row[c.key]);
    }
    sheet.addRow(values).commit();
  }

  sheet.commit();

  // Lightweight metadata sheet for generatedAt / filters.
  const info = workbook.addWorksheet('Report Info');
  info.columns = [
    { header: 'Field', key: 'field', width: 22 },
    { header: 'Value', key: 'value', width: 48 },
  ];
  info.getRow(1).font = { bold: true };
  info.getRow(1).commit();
  info.addRow({ field: 'Report', value: sanitizeSpreadsheetValue(title) }).commit();
  info.addRow({ field: 'Generated At (UTC)', value: sanitizeSpreadsheetValue(meta.generatedAt) }).commit();
  info.addRow({ field: 'From', value: sanitizeSpreadsheetValue(meta.filters.from || 'All') }).commit();
  info.addRow({ field: 'To', value: sanitizeSpreadsheetValue(meta.filters.to || 'All') }).commit();
  info.addRow({ field: 'Rows Exported', value: rows.length }).commit();
  if (exportMeta) {
    info.addRow({ field: 'Export Truncated', value: exportMeta.truncated ? 'Yes' : 'No' }).commit();
    info.addRow({ field: 'Export Limit', value: exportMeta.limit }).commit();
  }
  info.commit();

  await workbook.commit();
}

async function streamPdf(res, { type, title, columns, rows, meta, exportMeta = null }) {
  setAttachmentHeaders(res, {
    contentType: 'application/pdf',
    filename: `${type}-report.pdf`,
    exportMeta,
  });

  await new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 36 });
    doc.on('error', reject);
    res.on('error', reject);
    res.on('finish', resolve);
    doc.pipe(res);

    doc.fontSize(16).font('Helvetica-Bold').text(title);
    doc.moveDown(0.3);
    const truncNote = exportMeta?.truncated ? `   |   TRUNCATED at ${exportMeta.limit} rows` : '';
    doc.fontSize(9).font('Helvetica').fillColor('#444444')
      .text(`Generated (UTC): ${meta.generatedAt}   |   From: ${meta.filters.from || 'All'}   |   To: ${meta.filters.to || 'All'}   |   Rows: ${rows.length}${truncNote}`);
    doc.moveDown(0.8);

    const usableWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const colWidth = usableWidth / Math.max(1, columns.length);
    const startX = doc.page.margins.left;

    const drawHeader = () => {
      const y = doc.y;
      doc.fontSize(8).font('Helvetica-Bold').fillColor('#111111');
      columns.forEach((c, idx) => {
        doc.text(String(c.label), startX + idx * colWidth, y, {
          width: colWidth - 4,
          height: 18,
          ellipsis: true,
        });
      });
      doc.moveTo(startX, y + 15).lineTo(startX + usableWidth, y + 15).strokeColor('#999999').stroke();
      doc.y = y + 20;
    };

    drawHeader();
    doc.fontSize(7.5).font('Helvetica').fillColor('#222222');

    if (!rows.length) {
      doc.text('No records match the selected filters.');
    } else {
      for (const row of rows) {
        if (doc.y > doc.page.height - doc.page.margins.bottom - 24) {
          doc.addPage();
          drawHeader();
          doc.fontSize(7.5).font('Helvetica').fillColor('#222222');
        }
        const y = doc.y;
        columns.forEach((c, idx) => {
          const val = row[c.key];
          const text = val === null || val === undefined
            ? ''
            : typeof val === 'boolean'
              ? (val ? 'Yes' : 'No')
              : String(val);
          doc.text(text, startX + idx * colWidth, y, {
            width: colWidth - 4,
            height: 14,
            ellipsis: true,
          });
        });
        doc.y = y + 15;
      }
    }

    doc.end();
  });
}

module.exports = {
  FORMULA_PREFIX,
  sanitizeSpreadsheetValue,
  escapeCsvCell,
  streamCsv,
  streamXlsx,
  streamPdf,
};
