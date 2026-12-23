const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const LEFT = 48;
const RIGHT = 547;

function clean(value) {
  return String(value ?? "—").replace(/[\r\n\t]+/g, " ").replace(/[^\x20-\x7e]/g, "?");
}

function escapePdf(value) {
  return clean(value).replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
}

function money(value, currency) {
  const code = /^[a-z]{3}$/i.test(currency ?? "") ? currency.toUpperCase() : "USD";
  try { return new Intl.NumberFormat("en-US", { style: "currency", currency: code }).format(Number(value) || 0); }
  catch { return `${code} ${(Number(value) || 0).toFixed(2)}`; }
}

function date(value) {
  if (!value) return "—";
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? "—" : parsed.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function text(x, y, value, size = 10, font = "F1", color = "0.15 0.2 0.16") {
  return `BT /${font} ${size} Tf ${color} rg 1 0 0 1 ${x} ${y} Tm (${escapePdf(value)}) Tj ET\n`;
}

function line(x1, y1, x2, y2, color = "0.82 0.86 0.82") {
  return `${color} RG 0.7 w ${x1} ${y1} m ${x2} ${y2} l S\n`;
}

function wrap(value, max = 76) {
  const words = clean(value).split(/\s+/);
  const result = [];
  let row = "";
  for (const word of words) {
    if (row && `${row} ${word}`.length > max) { result.push(row); row = word; }
    else row = row ? `${row} ${word}` : word;
  }
  if (row) result.push(row);
  return result.length ? result : ["—"];
}

export function createInvoicePdf({ order, customer }) {
  const currency = order.currency;
  const pages = [];
  let stream = "";
  let y = 0;
  function startPage() {
    if (stream) pages.push(stream);
    stream = "";
    y = 790;
    stream += text(LEFT, y, "GreenBasket", 23, "F2", "0.10 0.31 0.20");
    stream += text(LEFT, y - 17, "SMART GROCERY MARKETPLACE", 8, "F2", "0.34 0.43 0.36");
    stream += text(RIGHT - 92, y, "INVOICE", 16, "F2", "0.10 0.31 0.20");
    stream += line(LEFT, y - 28, RIGHT, y - 28, "0.18 0.36 0.25");
    y -= 54;
  }
  function row(label, value, size = 9, maxChars = 78) {
    for (const part of wrap(`${label}: ${value}`, maxChars)) {
      if (y < 70) startPage();
      stream += text(LEFT, y, part, size);
      y -= 14;
    }
  }
  function section(title) {
    if (y < 100) startPage();
    y -= 7;
    stream += text(LEFT, y, title.toUpperCase(), 9, "F2", "0.10 0.31 0.20");
    y -= 16;
  }

  startPage();
  row("Invoice number", `INV-${order.orderNumber}`);
  row("Order ID", order.id);
  row("Order date", date(order.createdAt));
  y -= 7;
  section("Customer and delivery");
  row("Customer", customer?.name ?? order.deliveryInfo?.name);
  row("Email", customer?.email);
  row("Phone", order.deliveryInfo?.phone);
  for (const part of wrap(`Delivery address: ${order.deliveryInfo?.address}`, 78)) {
    if (y < 70) startPage();
    stream += text(LEFT, y, part, 9); y -= 14;
  }
  y -= 8;
  section("Products");
  stream += text(LEFT, y, "PRODUCT", 8, "F2", "0.34 0.43 0.36");
  stream += text(345, y, "QTY", 8, "F2", "0.34 0.43 0.36");
  stream += text(390, y, "UNIT PRICE", 8, "F2", "0.34 0.43 0.36");
  stream += text(490, y, "AMOUNT", 8, "F2", "0.34 0.43 0.36");
  y -= 8; stream += line(LEFT, y, RIGHT, y); y -= 17;
  for (const item of order.items ?? []) {
    if (y < 75) startPage();
    const nameRows = wrap(`${item.name} (${item.unit})`, 42);
    stream += text(LEFT, y, nameRows[0], 9);
    stream += text(345, y, item.quantity, 9);
    stream += text(390, y, money(item.effectiveUnitPrice, currency), 9);
    stream += text(490, y, money(item.lineSubtotal, currency), 9);
    y -= 14;
    for (const extra of nameRows.slice(1)) { stream += text(LEFT, y, extra, 8); y -= 12; }
    y -= 4;
  }
  y -= 4;
  section("Payment summary");
  const totals = [
    ["Subtotal", money(order.subtotal, currency)],
    ["Discount", `-${money(order.discountAmount, currency)}`],
    ["Delivery charge", money(order.deliveryFee, currency)],
    ["Total paid", money(order.totalAmount, currency)],
  ];
  for (const [label, value] of totals) {
    if (y < 70) startPage();
    stream += text(LEFT, y, label, label === "Total paid" ? 11 : 9, label === "Total paid" ? "F2" : "F1", "0.10 0.31 0.20");
    stream += text(470, y, value, label === "Total paid" ? 11 : 9, label === "Total paid" ? "F2" : "F1", "0.10 0.31 0.20");
    y -= label === "Total paid" ? 22 : 16;
  }
  row("Payment method", order.paymentMethod);
  row("Payment status", order.paymentStatus);
  row("Transaction ID", order.transactionId);
  row("Payment date", date(order.paidAt));
  pages.push(stream);

  const objects = [];
  const add = (body) => { objects.push(body); return objects.length; };
  const catalogId = add("");
  const pagesId = add("");
  const fontRegularId = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const fontBoldId = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");
  const pageIds = [];
  pages.forEach((content, index) => {
    const contentBytes = Buffer.from(content, "ascii");
    const contentId = add(`<< /Length ${contentBytes.length} >>\nstream\n${content}endstream`);
    const pageId = add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${contentId} 0 R >>`);
    pageIds.push(pageId);
    const pageNo = index + 1;
    const footer = `BT /F1 8 Tf 0.4 0.45 0.4 rg 1 0 0 1 ${RIGHT - 90} 30 Tm (Page ${pageNo} of ${pages.length}) Tj ET\n`;
    const footerId = add(`<< /Length ${Buffer.byteLength(footer, "ascii")} >>\nstream\n${footer}endstream`);
    objects[pageId - 1] = `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents [${contentId} 0 R ${footerId} 0 R] >>`;
  });
  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Count ${pageIds.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] >>`;

  let pdf = "%PDF-1.4\n%GreenBasket\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf, "ascii"));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, "ascii");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "ascii");
}
