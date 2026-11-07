import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import type { Project, Inspection, CheckItem, Photo } from '@/types';
import { blobToDataUrl } from './photos';
import { actionCell, isActionRequired, type ActionCell } from './vpd/bridge';

// Action cell colours (fill, text) for the Virtual PD close-out state.
const TONE_FILL: Record<ActionCell['tone'], [string, string]> = {
  red: ['#fee2e2', '#991b1b'],
  green: ['#dcfce7', '#166534'],
  blue: ['#dbeafe', '#1e40af'],
  amber: ['#fef3c7', '#92400e'],
  grey: ['#f3f4f6', '#374151'],
};

/** Rows for the action schedule: every action raised on this visit or carried into it. */
function scheduleItems(items: CheckItem[]): CheckItem[] {
  return items.filter((i) => isActionRequired(i) || !!i.externalQueryId);
}

const ukDate = (d?: string) => (d ? new Date(d).toLocaleDateString('en-GB') : '');

const NAVY = '#1B3A4F';
const ORANGE = '#D4741C';
const DARK_GREY = '#333333';
const LIGHT_GREEN = '#dcfce7';
const LIGHT_RED = '#fee2e2';
const LIGHT_GREY = '#f3f4f6';
function formatStatus(status: string): string {
  switch (status) {
    case 'pass': return 'PASS';
    case 'fail': return 'FAIL';
    case 'na': return 'N/A';
    case 'outstanding': return 'OUTSTANDING';
    default: return status.toUpperCase();
  }
}

interface ReportData {
  project: Project;
  inspection: Inspection;
  items: CheckItem[];
  photos: Photo[];
  sections: { key: string; title: string }[];
}

export async function generateReport(data: ReportData): Promise<jsPDF> {
  const { project, inspection, items, photos, sections } = data;
  const meta = project.config.metadata;
  const doc = new jsPDF('p', 'mm', 'a4');
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 15;
  const contentWidth = pageWidth - margin * 2;

  // Helper: add header/footer to every page
  function addHeaderFooter() {
    const totalPages = doc.getNumberOfPages();
    for (let i = 1; i <= totalPages; i++) {
      doc.setPage(i);

      // Header
      doc.setFillColor(NAVY);
      doc.rect(0, 0, pageWidth, 12, 'F');
      doc.setFontSize(7);
      doc.setTextColor('#ffffff');
      doc.text('Isles Safety Ltd | BRPD Site Inspection Report', margin, 8);

      // Footer
      doc.setFillColor('#f5f5f5');
      doc.rect(0, pageHeight - 10, pageWidth, 10, 'F');
      doc.setFontSize(6);
      doc.setTextColor(DARK_GREY);
      doc.text(
        `CONFIDENTIAL — ${meta.address || 'Site Address'}`,
        margin,
        pageHeight - 4
      );
      doc.text(`Page ${i} of ${totalPages}`, pageWidth - margin, pageHeight - 4, {
        align: 'right',
      });
    }
  }

  // Stats
  const total = items.length;
  const pass = items.filter((i) => i.status === 'pass').length;
  const fail = items.filter((i) => i.status === 'fail').length;
  const na = items.filter((i) => i.status === 'na').length;
  const outstanding = items.filter((i) => i.status === 'outstanding').length;
  const percent = total > 0 ? Math.round(((total - outstanding) / total) * 100) : 0;

  // ===== COVER PAGE =====
  // Orange accent bar
  doc.setFillColor(ORANGE);
  doc.rect(0, 0, pageWidth, 5, 'F');

  // Title block
  doc.setFillColor(NAVY);
  doc.rect(0, 5, pageWidth, 50, 'F');

  doc.setTextColor('#ffffff');
  doc.setFontSize(24);
  doc.text('BRPD Site Inspection Report', margin, 30);
  doc.setFontSize(11);
  doc.text('Isles Safety Ltd', margin, 40);
  doc.setFontSize(9);
  doc.text(`Visit ${inspection.visitNumber}`, margin, 48);

  // Project details
  let y = 70;
  doc.setTextColor(DARK_GREY);
  doc.setFontSize(14);
  doc.text(meta.name || 'Untitled Project', margin, y);
  y += 8;
  doc.setFontSize(10);
  doc.text(meta.address || '', margin, y);
  y += 12;

  const details = [
    ['Reference:', meta.reference || 'N/A'],
    ['Description:', meta.description || 'N/A'],
    ['Building Control:', meta.bcBody || 'N/A'],
    ['BC Contact:', meta.bcContact || 'N/A'],
    ['Inspector:', meta.inspector || 'N/A'],
    ['Inspector (Visit):', inspection.inspectorName || 'N/A'],
    ['Inspection Date:', inspection.date ? new Date(inspection.date).toLocaleDateString('en-GB') : 'N/A'],
    ['Site Contact:', inspection.siteContact || 'N/A'],
    ['Weather:', inspection.weather || 'N/A'],
  ];

  doc.setFontSize(9);
  for (const [label, value] of details) {
    doc.setFont('helvetica', 'bold');
    doc.text(label, margin, y);
    doc.setFont('helvetica', 'normal');
    doc.text(value, margin + 40, y);
    y += 6;
  }

  // ===== EXECUTIVE SUMMARY =====
  doc.addPage();
  y = 20;

  doc.setFontSize(16);
  doc.setTextColor(NAVY);
  doc.text('Executive Summary', margin, y);
  y += 10;

  // Summary table
  autoTable(doc, {
    startY: y,
    head: [['Metric', 'Value']],
    body: [
      ['Total Items Inspected', String(total)],
      ['Pass', String(pass)],
      ['Fail', String(fail)],
      ['N/A', String(na)],
      ['Outstanding', String(outstanding)],
      ['Completion', `${percent}%`],
    ],
    theme: 'grid',
    headStyles: { fillColor: NAVY, fontSize: 9 },
    bodyStyles: { fontSize: 9 },
    margin: { left: margin, right: margin },
    tableWidth: contentWidth / 2,
  });

  // ===== ACTION SCHEDULE =====
  // One row per action. The status cell is red "Action required" until Virtual
  // PD reports the close-out; then it turns green with the date and evidence,
  // and the cell links to the evidence (sign-in required in Virtual PD).
  // The observed status of the visit is NOT changed: it stays in the checklist.
  const schedule = scheduleItems(items);
  if (schedule.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    y = (doc as any).lastAutoTable.finalY + 12;
    if (y > pageHeight - 50) { doc.addPage(); y = 20; }
    doc.setFontSize(12);
    doc.setTextColor(NAVY);
    doc.text('Action Schedule', margin, y);
    y += 4;
    doc.setFontSize(7);
    doc.setTextColor(DARK_GREY);
    doc.text(
      project.config.vpd
        ? 'Close-out is tracked in Virtual PD. Status shown as at the date this report was generated.'
        : 'Not linked to Virtual PD: close-out status is not tracked for this project.',
      margin, y + 3,
    );
    y += 6;
    const cells = schedule.map((i) => actionCell(i));
    autoTable(doc, {
      startY: y,
      head: [['Ref', 'Action', 'Due', 'Evidence needed', 'Status']],
      body: schedule.map((i, n) => [i.ref, i.text, ukDate(i.dueDate), i.requiredVerification || '', cells[n].text]),
      theme: 'grid',
      headStyles: { fillColor: NAVY, fontSize: 8 },
      bodyStyles: { fontSize: 7, valign: 'top' },
      columnStyles: {
        0: { cellWidth: 16 },
        1: { cellWidth: contentWidth * 0.34 },
        2: { cellWidth: 17 },
        3: { cellWidth: contentWidth * 0.22 },
        4: { cellWidth: 'auto', fontStyle: 'bold' },
      },
      margin: { left: margin, right: margin },
      didParseCell: (data) => {
        if (data.section !== 'body' || data.column.index !== 4) return;
        const [fill, text] = TONE_FILL[cells[data.row.index].tone];
        data.cell.styles.fillColor = fill;
        data.cell.styles.textColor = text;
      },
      didDrawCell: (data) => {
        if (data.section !== 'body' || data.column.index !== 4) return;
        const link = cells[data.row.index].link;
        if (link) doc.link(data.cell.x, data.cell.y, data.cell.width, data.cell.height, { url: link });
      },
    });
  }

  // Non-compliant items list
  const failedItems = items.filter((i) => i.status === 'fail');
  if (failedItems.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    y = (doc as any).lastAutoTable.finalY + 15;

    doc.setFontSize(12);
    doc.setTextColor('#dc2626');
    doc.text('Non-Compliant Items', margin, y);
    y += 6;

    autoTable(doc, {
      startY: y,
      head: [['Ref', 'Item', 'Notes']],
      body: failedItems.map((i) => [i.ref, i.text, i.notes || '']),
      theme: 'grid',
      headStyles: { fillColor: '#dc2626', fontSize: 8 },
      bodyStyles: { fontSize: 7 },
      columnStyles: {
        0: { cellWidth: 20 },
        1: { cellWidth: contentWidth * 0.45 },
        2: { cellWidth: contentWidth * 0.35 },
      },
      margin: { left: margin, right: margin },
    });
  }

  // Outstanding items summary
  const outstandingItems = items.filter((i) => i.status === 'outstanding');
  if (outstandingItems.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    y = (doc as any).lastAutoTable.finalY + 15;

    if (y > pageHeight - 40) {
      doc.addPage();
      y = 20;
    }

    doc.setFontSize(12);
    doc.setTextColor(ORANGE);
    doc.text('Outstanding Items', margin, y);
    y += 6;

    autoTable(doc, {
      startY: y,
      head: [['Ref', 'Item', 'Notes']],
      body: outstandingItems.map((i) => [i.ref, i.text, i.notes || '']),
      theme: 'grid',
      headStyles: { fillColor: ORANGE, fontSize: 8 },
      bodyStyles: { fontSize: 7 },
      columnStyles: {
        0: { cellWidth: 20 },
        1: { cellWidth: contentWidth * 0.45 },
        2: { cellWidth: contentWidth * 0.35 },
      },
      margin: { left: margin, right: margin },
    });
  }

  // N/A items summary
  const naItems = items.filter((i) => i.status === 'na');
  if (naItems.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    y = (doc as any).lastAutoTable.finalY + 15;

    if (y > pageHeight - 40) {
      doc.addPage();
      y = 20;
    }

    doc.setFontSize(12);
    doc.setTextColor('#6b7280');
    doc.text('Not Applicable Items', margin, y);
    y += 6;

    autoTable(doc, {
      startY: y,
      head: [['Ref', 'Item', 'Notes']],
      body: naItems.map((i) => [i.ref, i.text, i.notes || '']),
      theme: 'grid',
      headStyles: { fillColor: '#6b7280', fontSize: 8 },
      bodyStyles: { fontSize: 7 },
      columnStyles: {
        0: { cellWidth: 20 },
        1: { cellWidth: contentWidth * 0.45 },
        2: { cellWidth: contentWidth * 0.35 },
      },
      margin: { left: margin, right: margin },
    });
  }

  // ===== FULL CHECKLIST =====
  // Group items by section using the sections config
  const allSectionKeys = [
    ...sections.map((s) => ({ key: s.key, title: s.title })),
    { key: 'commissioning', title: 'Commissioning Certificates — Status' },
    { key: 'declarations', title: 'Statutory Declarations' },
    { key: 'general', title: 'General Site Observations' },
  ];

  for (const section of allSectionKeys) {
    const sectionItems = items.filter((i) => i.section === section.key);
    if (sectionItems.length === 0) continue;

    doc.addPage();
    y = 20;

    doc.setFontSize(12);
    doc.setTextColor(NAVY);
    doc.text(section.title, margin, y);
    y += 6;

    autoTable(doc, {
      startY: y,
      head: [['Ref', 'Check Item', 'Status', 'Notes']],
      body: sectionItems.map((i) => {
        // Observed status stays as recorded; the close-out is added beside it.
        const closeOut = i.externalQueryId ? `Close-out: ${actionCell(i).text}` : '';
        return [i.ref, i.text, formatStatus(i.status), [i.notes, closeOut].filter(Boolean).join('\n')];
      }),
      theme: 'grid',
      headStyles: { fillColor: NAVY, fontSize: 8 },
      bodyStyles: { fontSize: 7 },
      columnStyles: {
        0: { cellWidth: 18 },
        1: { cellWidth: contentWidth * 0.45 },
        2: { cellWidth: 18 },
        3: { cellWidth: contentWidth - 18 - contentWidth * 0.45 - 18 },
      },
      margin: { left: margin, right: margin },
      didParseCell: function (data) {
        if (data.section === 'body' && data.column.index === 2) {
          const status = data.cell.raw?.toString().toLowerCase();
          if (status === 'pass') {
            data.cell.styles.fillColor = LIGHT_GREEN;
          } else if (status === 'fail') {
            data.cell.styles.fillColor = LIGHT_RED;
          } else if (status === 'n/a' || status === 'na') {
            data.cell.styles.fillColor = LIGHT_GREY;
          }
        }
        // Color whole row lightly
        if (data.section === 'body') {
          const rowItems2 = sectionItems[data.row.index];
          if (rowItems2) {
            if (rowItems2.status === 'pass') {
              data.cell.styles.fillColor = '#f0fdf4';
            } else if (rowItems2.status === 'fail') {
              data.cell.styles.fillColor = '#fef2f2';
            } else if (rowItems2.status === 'na') {
              data.cell.styles.fillColor = '#f9fafb';
            }
          }
        }
      },
    });

    // Embed photos for this section's items
    const sectionPhotos: { photo: Photo; itemRef: string }[] = [];
    for (const item of sectionItems) {
      const itemPhotos = photos.filter((p) => p.checkItemId === item.id);
      for (const photo of itemPhotos) {
        sectionPhotos.push({ photo, itemRef: item.ref });
      }
    }

    if (sectionPhotos.length > 0) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      y = (doc as any).lastAutoTable.finalY + 8;

      doc.setFontSize(9);
      doc.setTextColor(DARK_GREY);
      doc.text('Photos', margin, y);
      y += 4;

      let x = margin;
      const photoWidth = (contentWidth - 5) / 2;
      const photoHeight = 50;

      for (const { photo, itemRef } of sectionPhotos) {
        if (y + photoHeight + 10 > pageHeight - 15) {
          doc.addPage();
          y = 20;
          x = margin;
        }

        try {
          const dataUrl = await blobToDataUrl(photo.blob);
          doc.addImage(dataUrl, 'JPEG', x, y, photoWidth, photoHeight);

          // Caption
          doc.setFontSize(6);
          doc.setTextColor(DARK_GREY);
          doc.text(
            `${itemRef} — ${new Date(photo.timestamp).toLocaleString()}`,
            x,
            y + photoHeight + 3
          );
        } catch {
          // Skip if photo can't be loaded
        }

        if (x === margin) {
          x = margin + photoWidth + 5;
        } else {
          x = margin;
          y += photoHeight + 10;
        }
      }
    }
  }

  // ===== NON-COMPLIANT APPENDIX =====
  if (failedItems.length > 0) {
    doc.addPage();
    y = 20;

    doc.setFontSize(16);
    doc.setTextColor('#dc2626');
    doc.text('Non-Compliant Items — Detailed', margin, y);
    y += 10;

    for (const item of failedItems) {
      if (y > pageHeight - 40) {
        doc.addPage();
        y = 20;
      }

      doc.setFontSize(10);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(DARK_GREY);
      doc.text(`${item.ref}: ${item.text}`, margin, y, { maxWidth: contentWidth });
      y += 6;

      if (item.notes) {
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        doc.text(`Notes: ${item.notes}`, margin + 5, y, { maxWidth: contentWidth - 5 });
        const lines = doc.splitTextToSize(`Notes: ${item.notes}`, contentWidth - 5);
        y += lines.length * 4 + 4;
      }

      // Photos for this item
      const itemPhotos = photos.filter((p) => p.checkItemId === item.id);
      if (itemPhotos.length > 0) {
        for (const photo of itemPhotos) {
          if (y + 55 > pageHeight - 15) {
            doc.addPage();
            y = 20;
          }
          try {
            const dataUrl = await blobToDataUrl(photo.blob);
            doc.addImage(dataUrl, 'JPEG', margin + 5, y, 60, 45);
            doc.setFontSize(6);
            doc.text(new Date(photo.timestamp).toLocaleString(), margin + 5, y + 48);
            y += 52;
          } catch {
            // Skip
          }
        }
      }

      y += 5;
    }
  }

  // ===== CLOSE-OUT EVIDENCE =====
  // Full links, so they survive printing to paper (the cell links above do
  // not). Each needs a Virtual PD sign-in with access to the project.
  const closedOut = schedule.filter((i) => (i.evidenceFiles?.length || 0) > 0 || i.closedAt || i.closeOutNote);
  if (closedOut.length > 0) {
    doc.addPage();
    y = 20;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(16);
    doc.setTextColor(NAVY);
    doc.text('Close-out Evidence', margin, y);
    y += 6;
    doc.setFontSize(7);
    doc.setTextColor(DARK_GREY);
    doc.text('Links open in Virtual PD and need a sign-in with access to this project.', margin, y);
    y += 8;

    for (const item of closedOut) {
      if (y > pageHeight - 40) { doc.addPage(); y = 20; }
      const cell = actionCell(item);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9);
      doc.setTextColor(TONE_FILL[cell.tone][1]);
      const head = doc.splitTextToSize(`${item.ref}: ${cell.text}`, contentWidth);
      doc.text(head, margin, y);
      y += head.length * 4.2;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.setTextColor(DARK_GREY);
      const lines: string[] = [];
      if (item.closeOutNote) lines.push(`Contractor${item.closeOutBy ? `, ${item.closeOutBy}` : ''}: ${item.closeOutNote}`);
      if (item.decisionNote) lines.push(`${item.closureSource === 'inspector' ? 'Inspector' : 'Principal Designer'}${item.closedBy ? `, ${item.closedBy}` : ''}: ${item.decisionNote}`);
      for (const l of lines) {
        const wrapped = doc.splitTextToSize(l, contentWidth - 5);
        doc.text(wrapped, margin + 5, y);
        y += wrapped.length * 3.6;
      }
      for (const f of item.evidenceFiles || []) {
        if (y > pageHeight - 20) { doc.addPage(); y = 20; }
        doc.setTextColor('#1d4ed8');
        doc.textWithLink(`${f.name} (${ukDate(f.uploadedAt)})`, margin + 5, y, { url: f.url });
        y += 3.6;
        doc.setFontSize(6);
        doc.setTextColor('#6b7280');
        doc.text(f.url, margin + 8, y);
        doc.setFontSize(8);
        y += 3.8;
      }
      doc.setTextColor(DARK_GREY);
      y += 4;
    }
  }

  // ===== SIGN-OFF =====
  doc.addPage();
  y = 20;

  doc.setFontSize(16);
  doc.setTextColor(NAVY);
  doc.text('Sign-Off', margin, y);
  y += 15;

  doc.setFontSize(10);
  doc.setTextColor(DARK_GREY);

  const signOffFields = [
    ['Inspector:', inspection.inspectorName || meta.inspector || ''],
    ['Company:', meta.company || 'Isles Safety Ltd'],
    ['Date:', inspection.date ? new Date(inspection.date).toLocaleDateString('en-GB') : ''],
    ['Next Inspection:', inspection.nextVisitDate ? new Date(inspection.nextVisitDate).toLocaleDateString('en-GB') : 'TBC'],
  ];

  for (const [label, value] of signOffFields) {
    doc.setFont('helvetica', 'bold');
    doc.text(label, margin, y);
    doc.setFont('helvetica', 'normal');
    doc.text(value, margin + 40, y);
    y += 8;
  }

  if (inspection.signedOffAt) {
    doc.setFont('helvetica', 'bold');
    doc.text('Signed off:', margin, y);
    doc.setFont('helvetica', 'normal');
    doc.text(`${new Date(inspection.signedOffAt).toLocaleString('en-GB')}${inspection.signedOffBy ? ` by ${inspection.signedOffBy}` : ''}`, margin + 40, y);
    y += 8;
  }

  // Key actions: failed items whose action is not yet closed out.
  const openFailed = failedItems.filter((i) => {
    const s = i.vpdStatus;
    return s !== 'closed' && s !== 'wont_close' && s !== 'withdrawn';
  });
  if (openFailed.length > 0) {
    y += 5;
    doc.setFont('helvetica', 'bold');
    doc.text('Key Actions Required:', margin, y);
    y += 6;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    for (const item of openFailed.slice(0, 10)) {
      doc.text(`• ${item.ref}: ${item.text}`, margin + 5, y, { maxWidth: contentWidth - 5 });
      y += 5;
    }
    if (openFailed.length > 10) {
      doc.text(`... and ${openFailed.length - 10} more items`, margin + 5, y);
      y += 5;
    }
  }

  // Signature line
  y += 15;
  doc.setDrawColor(DARK_GREY);
  doc.line(margin, y, margin + 80, y);
  y += 5;
  doc.setFontSize(8);
  doc.text('Signature', margin, y);

  y += 10;
  doc.line(margin, y, margin + 80, y);
  y += 5;
  doc.text('Date', margin, y);

  // Add headers/footers to all pages
  addHeaderFooter();

  return doc;
}
