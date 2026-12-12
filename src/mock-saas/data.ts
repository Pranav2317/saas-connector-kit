/** Deterministic fake billing data for the mock SaaS. Same seed -> same dataset. */

export type Resource = "customers" | "invoices" | "payments" | "events";
export type Rec = Record<string, unknown>;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BASE = Date.UTC(2026, 0, 1);
const iso = (ms: number) => new Date(ms).toISOString();
const HOUR = 3_600_000;

const FIRST = ["Asha", "Ravi", "Meera", "Kabir", "Isha", "Arjun", "Nina", "Dev", "Tara", "Omar", "Lena", "Yuki"];
const LAST = ["Rao", "Iyer", "Shah", "Khan", "Das", "Menon", "Gupta", "Silva", "Ito", "Novak"];
const COMPANIES = ["Acme", "Globex", "Initech", "Umbrella", "Hooli", "Stark", "Wayne", "Tyrell"];
const COUNTRIES = ["IN", "US", "DE", "JP", "BR", "GB"];
const TAGS = ["enterprise", "smb", "trial", "partner", "churn-risk"];

export const DEFAULT_SIZES: Record<Resource, number> = { customers: 57, invoices: 45, payments: 33, events: 28 };

export function generateDataset(sizes: Record<Resource, number> = DEFAULT_SIZES, seed = 42): Record<Resource, Rec[]> {
  const rnd = mulberry32(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]!;

  const customers: Rec[] = Array.from({ length: sizes.customers }, (_, i) => {
    const first = pick(FIRST);
    const last = pick(LAST);
    const created = BASE + i * 6 * HOUR;
    return {
      id: `cus_${String(i + 1).padStart(4, "0")}`,
      name: `${first} ${last}`,
      email: `${first}.${last}${i + 1}@example.com`.toLowerCase(),
      company: { name: pick(COMPANIES), country: pick(COUNTRIES) },
      tags: [pick(TAGS)],
      is_active: rnd() > 0.2,
      lifetime_value: Math.round(rnd() * 500_000) / 100,
      created_at: iso(created),
      updated_at: iso(created + Math.floor(rnd() * 48) * HOUR),
    };
  });

  const invoices: Rec[] = Array.from({ length: sizes.invoices }, (_, i) => ({
    id: 1000 + i,
    customer_id: customers[i % customers.length]!.id,
    amount_cents: 500 + Math.floor(rnd() * 200_000),
    currency: pick(["INR", "USD", "EUR"]),
    status: pick(["draft", "open", "paid", "void"]),
    line_items: [{ sku: `SKU-${1 + Math.floor(rnd() * 20)}`, qty: 1 + Math.floor(rnd() * 5) }],
    issued_at: iso(BASE + i * 5 * HOUR),
  }));

  const payments: Rec[] = Array.from({ length: sizes.payments }, (_, i) => ({
    id: `pay_${String(i + 1).padStart(4, "0")}`,
    invoice_id: invoices[i % invoices.length]!.id,
    amount: Math.round(rnd() * 200_000) / 100,
    method: pick(["card", "upi", "bank_transfer"]),
    created_at: iso(BASE + i * 7 * HOUR),
  }));

  const events: Rec[] = Array.from({ length: sizes.events }, (_, i) => ({
    id: i + 1,
    type: pick(["invoice.created", "invoice.paid", "customer.updated"]),
    occurred_at: iso(BASE + i * 3 * HOUR),
    payload: { source: pick(["api", "dashboard"]), version: 1 },
  }));

  return { customers, invoices, payments, events };
}
