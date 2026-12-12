import { NextResponse } from "next/server";

import { getCurrentCustomer } from "@/lib/auth";
import { deliveryFeeFor, orderReference, totalFor } from "@/lib/checkout";
import { isDatabaseConfigured, newId, query, withTransaction } from "@/lib/db";
import { renderBrandedEmail } from "@/lib/email-template";
import { sendMail } from "@/lib/mailer";
import { PAYMENT_METHOD, DELIVERY_WINDOW_DAYS } from "@/lib/shipping";
import { SHOP_PRODUCTS, formatPkr } from "@/lib/shop";

export const runtime = "nodejs";

/** Static slug → SKU map; dashboard slugs get the SKU appended on edit. */
const BASE_SKU_BY_SLUG = new Map(
  SHOP_PRODUCTS.map((product) => [product.slug, product.sku]),
);

interface OrderItemPayload {
  name?: unknown;
  variant?: unknown;
  slug?: unknown;
  price?: unknown;
  quantity?: unknown;
}

interface OrderPayload {
  fullName?: unknown;
  phone?: unknown;
  email?: unknown;
  address?: unknown;
  city?: unknown;
  postalCode?: unknown;
  notes?: unknown;
  referral?: unknown;
  items?: OrderItemPayload[];
}

export async function POST(request: Request) {
  let payload: OrderPayload;
  try {
    payload = (await request.json()) as OrderPayload;
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  const fullName = String(payload.fullName ?? "").trim();
  const phone = String(payload.phone ?? "").trim();
  const email = String(payload.email ?? "").trim();
  const address = String(payload.address ?? "").trim();
  const city = String(payload.city ?? "").trim();
  const postalCode = String(payload.postalCode ?? "").trim();
  const notes = String(payload.notes ?? "").trim();
  const referral = String(payload.referral ?? "").trim().slice(0, 240);

  const items = (Array.isArray(payload.items) ? payload.items : [])
    .map((item) => ({
      name: String(item.name ?? "").trim(),
      variant: String(item.variant ?? "").trim(),
      slug: String(item.slug ?? "").trim(),
      price: Number(item.price ?? 0),
      quantity: Number(item.quantity ?? 0),
    }))
    .filter((item) => item.name && item.quantity > 0);

  if (!fullName || !phone || !address || !city || items.length === 0) {
    return NextResponse.json(
      { error: "Missing required order details." },
      { status: 400 },
    );
  }

  const subtotal = items.reduce(
    (sum, item) => sum + item.price * item.quantity,
    0,
  );
  const delivery = deliveryFeeFor(subtotal);
  const total = totalFor(subtotal);
  const reference = orderReference();

  const customer = await getCurrentCustomer();

  const lines = [
    `New order: ${reference}`,
    "",
    "Customer",
    `Name: ${fullName}`,
    `Phone: ${phone}`,
    email ? `Email: ${email}` : null,
    "",
    "Delivery",
    `Address: ${address}`,
    `City: ${city}`,
    postalCode ? `Postal code: ${postalCode}` : null,
    notes ? `Notes: ${notes}` : null,
    "",
    "Items",
    ...items.map(
      (item) =>
        `- ${item.name} (${item.variant}) x${item.quantity} — ${formatPkr(
          item.price * item.quantity,
        )}`,
    ),
    "",
    `Subtotal: ${formatPkr(subtotal)}`,
    `Delivery: ${delivery === 0 ? "Free" : formatPkr(delivery)}`,
    `Total: ${formatPkr(total)}`,
    `Payment: ${PAYMENT_METHOD}`,
    referral ? `Attribution: ${referral}` : null,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");

  let saved = false;
  try {
    saved = await saveOrder({
      reference,
      customerId: customer?.id ?? null,
      customerName: fullName,
      customerPhone: phone,
      customerEmail: email,
      address,
      city,
      notes: [notes, referral ? `Referral: ${referral}` : ""]
        .filter(Boolean)
        .join("\n"),
      subtotal,
      delivery,
      total,
      items,
    });
  } catch (error) {
    console.error("Order could not be saved to the database:", error);
  }

  // Once the order is in the database it is captured, so the notification
  // emails run in the background and a mail problem never shows the customer
  // an error (which also led to duplicate re-submitted orders). Without a
  // database row, the admin email is the only record, so it must succeed.
  const adminMail = sendMail({
    subject: `New order ${reference} — ${fullName}`,
    text: lines,
    html: renderBrandedEmail({
      preheader: `New order ${reference} from ${fullName}`,
      heading: "New order received",
      intro: `Order ${reference} was placed on nutripak.net.`,
      sections: [
        {
          title: "Customer",
          rows: [
            { label: "Name", value: fullName },
            { label: "Phone", value: phone },
            ...(email ? [{ label: "Email", value: email }] : []),
          ],
        },
        {
          title: "Delivery",
          rows: [
            { label: "Address", value: address },
            { label: "City", value: city },
            ...(postalCode
              ? [{ label: "Postal code", value: postalCode }]
              : []),
            ...(notes ? [{ label: "Notes", value: notes }] : []),
          ],
        },
        {
          title: "Items",
          items: items.map((item) => ({
            name: item.name,
            meta: `${item.variant} · Qty ${item.quantity}`,
            amount: formatPkr(item.price * item.quantity),
          })),
        },
        {
          title: "Summary",
          rows: [
            { label: "Subtotal", value: formatPkr(subtotal) },
            {
              label: "Delivery",
              value: delivery === 0 ? "Free" : formatPkr(delivery),
            },
            { label: "Total", value: formatPkr(total) },
            { label: "Payment", value: PAYMENT_METHOD },
          ],
        },
        ...(referral
          ? [
              {
                title: "Attribution",
                rows: [{ label: "Referral", value: referral }],
              },
            ]
          : []),
      ],
      footerNote: "Confirm this order with the customer before dispatch.",
    }),
    replyTo: email || undefined,
  });

  if (saved) {
    adminMail.catch((error) => {
      console.error(`Order email failed for saved order ${reference}:`, error);
    });
  } else {
    try {
      await adminMail;
    } catch (error) {
      console.error("Order email failed:", error);
      return NextResponse.json(
        { error: "We could not submit your order. Please try again." },
        { status: 502 },
      );
    }
  }

  // Customer-facing confirmation. Best-effort: the order is already captured
  // and the admin inbox has been notified, so a mail hiccup must not make the
  // customer think their order failed.
  if (email) {
    const customerLines = [
      `Your Nutripak order is confirmed: ${reference}`,
      "",
      `Hi ${fullName},`,
      "",
      "Thank you for your order. Our team will call or message you on",
      `${phone} within a few hours to confirm the order before dispatch.`,
      "",
      "Order summary",
      ...items.map(
        (item) =>
          `- ${item.name} (${item.variant}) x${item.quantity} — ${formatPkr(
            item.price * item.quantity,
          )}`,
      ),
      "",
      `Subtotal: ${formatPkr(subtotal)}`,
      `Delivery: ${delivery === 0 ? "Free" : formatPkr(delivery)}`,
      `Total: ${formatPkr(total)}`,
      `Payment: ${PAYMENT_METHOD}`,
      "",
      "Delivery details",
      `Address: ${address}`,
      `City: ${city}`,
      postalCode ? `Postal code: ${postalCode}` : null,
      `Delivery window: ${DELIVERY_WINDOW_DAYS} business days`,
      notes ? `Notes: ${notes}` : null,
      "",
      "Need help? Reply to this email or message us on WhatsApp.",
    ]
      .filter((line): line is string => line !== null)
      .join("\n");

    sendMail({
      to: email,
      subject: `Order confirmed — ${reference}`,
      text: customerLines,
      html: renderBrandedEmail({
        preheader: `Order ${reference} confirmed — total ${formatPkr(total)}`,
        heading: "Your order is confirmed",
        intro: `Thank you, ${fullName}. Order ${reference} has been received. Our team will call or message you on ${phone} within a few hours to confirm dispatch.`,
        sections: [
          {
            title: "Order",
            rows: [
              { label: "Order number", value: reference },
              { label: "Total", value: formatPkr(total) },
              { label: "Payment", value: PAYMENT_METHOD },
            ],
          },
          {
            title: "Items",
            items: items.map((item) => ({
              name: item.name,
              meta: `${item.variant} · Qty ${item.quantity}`,
              amount: formatPkr(item.price * item.quantity),
            })),
          },
          {
            title: "Summary",
            rows: [
              { label: "Subtotal", value: formatPkr(subtotal) },
              {
                label: "Delivery",
                value: delivery === 0 ? "Free" : formatPkr(delivery),
              },
              { label: "Total", value: formatPkr(total) },
            ],
          },
          {
            title: "Delivery",
            rows: [
              { label: "Name", value: fullName },
              { label: "Phone", value: phone },
              { label: "Address", value: address },
              { label: "City", value: city },
              ...(postalCode
                ? [{ label: "Postal code", value: postalCode }]
                : []),
              {
                label: "Delivery window",
                value: `${DELIVERY_WINDOW_DAYS} business days`,
              },
              ...(notes ? [{ label: "Notes", value: notes }] : []),
            ],
          },
        ],
        footerNote:
          "Need help? Reply to this email or message us on WhatsApp. Keep your order number handy.",
      }),
    }).catch((error) => {
      console.error("Customer confirmation email failed:", error);
    });
  }

  return NextResponse.json({ ok: true, reference, total });
}

interface PersistedOrderItem {
  name: string;
  slug: string;
  price: number;
  quantity: number;
}

interface PersistedOrder {
  reference: string;
  customerId: string | null;
  customerName: string;
  customerPhone: string;
  customerEmail: string;
  address: string;
  city: string;
  notes: string;
  subtotal: number;
  delivery: number;
  total: number;
  items: PersistedOrderItem[];
}

/**
 * Mirrors the submitted order into the dashboard database. Returns true once
 * the order row is committed; when the database is unavailable the admin
 * email becomes the record of the order.
 */
async function saveOrder(order: PersistedOrder): Promise<boolean> {
  if (!isDatabaseConfigured()) return false;

  const slugs = Array.from(
    new Set(order.items.map((item) => item.slug).filter(Boolean)),
  );
  const skus = Array.from(
    new Set(
      slugs
        .map((slug) => BASE_SKU_BY_SLUG.get(slug))
        .filter((sku): sku is string => Boolean(sku)),
    ),
  );

  const products = slugs.length
    ? await query<{ id: string; slug: string; sku: string }>(
        `SELECT id, slug, sku FROM "Product"
         WHERE slug = ANY($1::text[]) OR sku = ANY($2::text[])`,
        [slugs, skus],
      )
    : null;

  const byKey = new Map<string, { id: string; slug: string; sku: string }>();
  for (const row of products?.rows ?? []) {
    byKey.set(row.slug, row);
    byKey.set(row.sku, row);
  }

  await withTransaction(async (client) => {
    const orderId = newId();

    await client.query(
      `INSERT INTO "Order"
         (id, "orderNumber", "customerId", "customerName", "customerPhone",
          "customerEmail", address, city, notes, subtotal, "deliveryCharges",
          total, "paymentMethod", "createdAt", "updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now(), now())`,
      [
        orderId,
        order.reference,
        order.customerId,
        order.customerName,
        order.customerPhone,
        order.customerEmail || null,
        order.address,
        order.city,
        order.notes || null,
        order.subtotal,
        order.delivery,
        order.total,
        "COD",
      ],
    );

    for (const item of order.items) {
      const product =
        byKey.get(item.slug) ?? byKey.get(BASE_SKU_BY_SLUG.get(item.slug) ?? "");
      await client.query(
        `INSERT INTO "OrderItem"
           (id, "orderId", "productId", "productName", sku, "unitPrice", quantity)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          newId(),
          orderId,
          product?.id ?? null,
          item.name,
          product?.sku ?? item.slug,
          item.price,
          item.quantity,
        ],
      );
    }
  });
  return true;
}
