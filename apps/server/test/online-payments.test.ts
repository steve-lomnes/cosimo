import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { org } from "@cosimo/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFString } from "pdf-lib";
import { registeredJobs, type Scheduler } from "../src/jobs/scheduler.ts";
import { readZip } from "../src/services/archive.ts";
import { exportOrgBytes } from "../src/services/export.ts";
import type { Mailer, SentMail } from "../src/services/mailer.ts";
import {
  payUrl,
  pollInterval,
  pollPayments,
  refreshCashBalances,
  saveSettings,
  staleUnhandledEvents,
  syncRefunds,
} from "../src/services/online-payments.ts";
import {
  type CreateSessionInput,
  type DisputeMovement,
  type MethodStatus,
  type PaymentMethodType,
  type PaymentProvider,
  ProviderError,
  type ProviderEvent,
  type ProviderPayout,
  type ProviderRefund,
  type SessionResult,
} from "../src/services/payment-providers/index.ts";
import {
  type StripeCredentials,
  setStripeFactory,
  stripeSignature,
  verifyStripeWebhook,
  WEBHOOK_EVENTS_VERSION,
} from "../src/services/payment-providers/stripe.ts";
import {
  addMember,
  anon,
  type Client,
  createOrg,
  createTestEnv,
  DB_MODE,
  login,
  type TestEnv,
} from "./harness.ts";

const KEY = `${"sk_"}test_abcdefghijklmnopqrstuvwxyz`;
const WHSEC = `${"whsec_"}fakesigningsecret0123456789`;

type Paid = Extract<SessionResult, { kind: "payment_succeeded" }>;

const PERMISSIONS = [
  "Customers: Read",
  "PaymentIntents: Read",
  "Charges: Read",
  "Balance transactions: Read",
  "Events: Read",
  "Refunds: Read",
  "Disputes: Read",
  "Payouts: Read",
  "Customers: Write",
  "Checkout Sessions: Write",
  "Webhook Endpoints: Write",
];

/** A scripted Stripe: sessions live in memory and tests move them through their states. */
class FakeStripe implements PaymentProvider {
  readonly name = "stripe" as const;
  creds: StripeCredentials = { secretKey: "" };
  created: CreateSessionInput[] = [];
  sessions = new Map<string, SessionResult>();
  events = new Map<string, ProviderEvent>();
  fees = new Map<string, { fee: number; balanceTxnId: string }>();
  webhooks: { id: string; url: string }[] = [];
  deletedWebhooks: string[] = [];
  updatedWebhooks: { id: string; events: string[] }[] = [];
  customers: string[] = [];
  customerKeys: (string | undefined)[] = [];
  getSessionCalls = 0;
  /** Every create request, including the ones that failed. */
  attempts: CreateSessionInput[] = [];
  /** Errors the next creates throw, in order. */
  failNext: ProviderError[] = [];
  /** Methods Stripe rejects as not active in the account. */
  inactive = new Set<PaymentMethodType>();
  /** Customers that don't exist in this account (`always`: every customer). */
  missingCustomers = new Set<string>();
  allCustomersMissing = false;
  /** Setup check answers: permissions the key lacks, method statuses, no Account: Read. */
  deniedPermissions = new Set<string>();
  methodStatus: Partial<Record<PaymentMethodType, MethodStatus>> = {};
  accountReadDenied = false;
  /** Refunds, dispute movements by dispute, payouts, and cash balances by customer. */
  refunds: ProviderRefund[] = [];
  disputes = new Map<string, DisputeMovement[]>();
  payouts = new Map<string, ProviderPayout>();
  cashBalances = new Map<string, number>();
  cashBalanceCalls: string[] = [];
  /** The key lacks Refunds: Read. */
  refundsDenied = false;
  #n = 0;

  async testConnection() {
    if (this.creds.secretKey.includes("revoked")) throw new ProviderError("Stripe: Invalid API Key", 401);
    return { accountName: "Test Studio", livemode: this.creds.secretKey.includes("_live_") };
  }
  async checkSetup(methods: PaymentMethodType[], webhookUrl?: string | null) {
    return {
      permissions: PERMISSIONS.map((name) =>
        this.deniedPermissions.has(name)
          ? { name, ok: false, detail: `Stripe: The provided key lacks ${name}.` }
          : { name, ok: true, detail: null },
      ),
      methods: methods.map((type) =>
        this.accountReadDenied
          ? {
              type,
              status: "unknown" as const,
              detail: "Add Account: Read to the key to let Cosimo check payment methods.",
            }
          : { type, status: this.methodStatus[type] ?? ("active" as const), detail: null },
      ),
      missingEvents: webhookUrl ? [] : null,
    };
  }
  async ensureCustomer(contact: { id: string }, key?: string) {
    this.customers.push(contact.id);
    this.customerKeys.push(key);
    return key ? `cus_${contact.id}_${++this.#n}` : `cus_${contact.id}`;
  }
  async createSession(i: CreateSessionInput) {
    this.attempts.push(i);
    const fail = this.failNext.shift();
    if (fail) throw fail;
    if (this.allCustomersMissing || this.missingCustomers.has(i.customerId))
      throw new ProviderError(
        `Stripe: No such customer: '${i.customerId}'`,
        400,
        "resource_missing",
        "customer",
      );
    const off = i.methods.find((m) => this.inactive.has(m));
    if (off)
      throw new ProviderError(
        `Stripe: The payment method type provided: ${off} is invalid. Please ensure the provided type is activated in your dashboard.`,
        400,
        "parameter_invalid",
        "payment_method_types",
      );
    this.created.push(i);
    const id = `cs_test_${++this.#n}`;
    const url = `https://checkout.stripe.test/${id}`;
    this.sessions.set(id, { kind: "open", sessionId: id, invoiceId: i.invoice.id, url });
    return { id, url, expiresAt: new Date(Date.now() + 86_400_000).toISOString() };
  }
  async getSession(id: string) {
    this.getSessionCalls++;
    // Yield so concurrent recording paths interleave as they would over the network.
    await Bun.sleep(5);
    const s = this.sessions.get(id);
    if (!s) throw new ProviderError("Stripe: No such checkout.session", 404);
    return s;
  }
  async expireSession(id: string) {
    const s = this.sessions.get(id);
    if (s?.kind !== "open") throw new ProviderError("Stripe: Only open sessions can be expired", 400);
    this.sessions.set(id, { kind: "expired", sessionId: id, invoiceId: s.invoiceId });
  }
  async sessionForPaymentIntent(pi: string) {
    for (const s of this.sessions.values())
      if (s.kind === "payment_succeeded" && s.paymentId === pi) return s.sessionId;
    return null;
  }
  async paymentFee(pi: string) {
    return this.fees.get(pi) ?? null;
  }
  async fetchEvent(id: string) {
    const e = this.events.get(id);
    if (!e) throw new ProviderError("Stripe: No such event", 404);
    return e;
  }
  #refundsRead() {
    if (this.refundsDenied)
      throw new ProviderError("Stripe: The provided key does not have the required permissions", 403);
  }
  async listRefunds() {
    await Bun.sleep(2);
    this.#refundsRead();
    return [...this.refunds];
  }
  async getRefundsForPayment(pi: string) {
    await Bun.sleep(2);
    this.#refundsRead();
    return this.refunds.filter((r) => r.paymentIntentId === pi);
  }
  async getDispute(id: string) {
    await Bun.sleep(2);
    const d = this.disputes.get(id);
    if (!d) throw new ProviderError("Stripe: No such dispute", 404);
    return [...d];
  }
  async listDisputes() {
    return [...this.disputes.values()].flat();
  }
  async listPayouts() {
    return [...this.payouts.values()].filter((p) => p.status === "paid");
  }
  async getPayout(id: string) {
    const p = this.payouts.get(id);
    if (!p) throw new ProviderError("Stripe: No such payout", 404);
    return p;
  }
  async getCashBalance(customerId: string) {
    this.cashBalanceCalls.push(customerId);
    return this.cashBalances.get(customerId) ?? 0;
  }
  verifyWebhook(sig: string | undefined, raw: string, now?: number) {
    return verifyStripeWebhook(this.creds.webhookSecret, sig, raw, now);
  }
  async registerWebhook(url: string) {
    const id = `we_${++this.#n}`;
    this.webhooks.push({ id, url });
    return { id, secret: WHSEC };
  }
  async updateWebhook(id: string, events: readonly string[]) {
    this.updatedWebhooks.push({ id, events: [...events] });
  }
  async deleteWebhook(id: string) {
    this.deletedWebhooks.push(id);
  }

  /** Move a session to paid. */
  pay(sessionId: string, p: Partial<Paid> & { gross: number }) {
    const cur = this.sessions.get(sessionId)!;
    const paid: Paid = {
      kind: "payment_succeeded",
      sessionId,
      invoiceId: cur.invoiceId,
      customerId: null,
      paymentId: `pi_${sessionId}`,
      currency: "USD",
      fee: null,
      balanceTxnId: null,
      methodType: "card",
      paidAt: new Date().toISOString().slice(0, 10),
      ...p,
    };
    this.sessions.set(sessionId, paid);
    return paid;
  }
  set(sessionId: string, kind: "payment_processing" | "payment_failed" | "expired") {
    const cur = this.sessions.get(sessionId)!;
    this.sessions.set(sessionId, { kind, sessionId, invoiceId: cur.invoiceId });
  }
}

let env: TestEnv;
let owner: Client;
let keeper: Client;
let orgId: string;
let customer: string;
let acct: Record<string, string>;
let mail: SentMail[];
let fake: FakeStripe;
let restore: () => void;
const base = () => `/api/v1/orgs/${orgId}`;

const db = async () => (await env.ctx.orgs.mustOpen(orgId)).db;

async function newInvoice(amount: number, extra: Record<string, unknown> = {}) {
  const r = await owner.json("POST", `${base()}/invoices`, {
    customer_id: customer,
    issue_date: "2026-03-01",
    lines: [{ description: "Design", quantity_milli: 1000, unit_price: amount, account_id: acct["4000"] }],
    ...extra,
  });
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  return r.body;
}

async function openInvoice(amount: number) {
  const inv = await newInvoice(amount, { online_pay_enabled: true });
  const r = await owner.json("POST", `${base()}/invoices/${inv.id}/finalize`, {});
  if (r.status !== 200) throw new Error(JSON.stringify(r.body));
  return r.body.invoice;
}

async function getInvoice(id: string) {
  return (await owner.json("GET", `${base()}/invoices/${id}`)).body;
}

/** Open a pay link as the customer (no session). */
async function visit(url: string, query = "") {
  const path = new URL(url).pathname;
  return anon(env).req("GET", `${path}${query}`);
}

/** Open the pay link and return the checkout session it redirected to. */
async function checkout(inv: { pay_url: string }) {
  const res = await visit(inv.pay_url);
  expect(res.status).toBe(303);
  const loc = res.headers.get("location")!;
  return loc.slice(loc.lastIndexOf("/") + 1);
}

let evt = 0;
function signed(body: string, secret = WHSEC, at = Math.floor(Date.now() / 1000)) {
  return `t=${at},v1=${stripeSignature(secret, at, body)}`;
}
/** POST a raw body, as Stripe does (the signature covers the exact bytes). */
function deliver(body: string, sig: string | undefined) {
  return env.app.request(`/api/v1/webhooks/payments/stripe/${orgId}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(sig ? { "stripe-signature": sig } : {}) },
    body,
  });
}
async function webhook(
  type: string,
  objectId: string,
  opts: { id?: string; object?: Record<string, unknown> } = {},
) {
  const id = opts.id ?? `evt_${++evt}`;
  const body = JSON.stringify({ id, type, data: { object: { id: objectId, ...opts.object } } });
  return { res: await deliver(body, signed(body)), id };
}

/** Webhooks are processed after the response; wait until every stored event has an outcome. */
async function settle() {
  for (let i = 0; i < 200; i++) {
    const open = await (await db())
      .select({ n: sql<number>`count(*)` })
      .from(org.providerEvents)
      .where(sql`${org.providerEvents.result} is null`)
      .get();
    if (!Number(open?.n)) return;
    await Bun.sleep(10);
  }
  throw new Error("webhook processing did not finish");
}

async function providerPayments(invoiceId: string) {
  return (await db())
    .select()
    .from(org.providerPayments)
    .where(eq(org.providerPayments.invoiceId, invoiceId))
    .all();
}

async function postedBalance(accountId: string) {
  const r = await (await db())
    .select({ total: sql<number>`coalesce(sum(${org.journalLines.amount}), 0)` })
    .from(org.journalLines)
    .innerJoin(org.journalEntries, eq(org.journalEntries.id, org.journalLines.entryId))
    .where(and(eq(org.journalLines.accountId, accountId), eq(org.journalEntries.status, "posted")))
    .get();
  return Number(r?.total ?? 0);
}

async function setUpStripe(body: Record<string, unknown> = {}) {
  const r = await owner.json("PUT", `${base()}/online-payments`, {
    provider: "stripe",
    secret_key: KEY,
    methods: ["card", "us_bank_account"],
    ...body,
  });
  expect(r.status).toBe(200);
  return r.body;
}

beforeAll(async () => {
  fake = new FakeStripe();
  restore = setStripeFactory((creds) => {
    fake.creds = creds;
    return fake;
  });
  env = await createTestEnv({ configure: (c) => (c.server.public_url = "https://books.example.com") });
  mail = (env.ctx.services.mailer as Mailer).useTestTransport();
  owner = await login(env, "pay-owner@example.com");
  keeper = await login(env, "pay-keeper@example.com");
  orgId = await createOrg(env, owner, "Pay Co", { basis: "accrual" });
  await addMember(env, orgId, keeper.userId, "bookkeeper");
  const r = await owner.json("GET", `${base()}/accounts`);
  acct = Object.fromEntries(r.body.data.map((a: any) => [a.code, a.id]));
  customer = (
    await owner.json("POST", `${base()}/contacts`, {
      kind: "customer",
      name: "Globex",
      email: "ap@globex.test",
    })
  ).body.id;
});
afterAll(async () => {
  restore();
  await env.close();
});
beforeEach(() => env.ctx.rateLimiter.reset());

describe(`online payment settings (${DB_MODE})`, () => {
  test("off by default, and bookkeepers can't read or change the settings", async () => {
    const g = await owner.json("GET", `${base()}/online-payments`);
    expect(g.status).toBe(200);
    expect(g.body).toMatchObject({ provider: "off", secret_key_set: false, webhook_mode: null });
    expect((await keeper.json("GET", `${base()}/online-payments`)).status).toBe(403);
    expect(
      (await keeper.json("PUT", `${base()}/online-payments`, { provider: "stripe", secret_key: KEY })).status,
    ).toBe(403);
  });

  test("AI assistants are rejected even with the owner role", async () => {
    const mcp = { actor: "mcp" as const, role: "owner" as const, userId: owner.userId, proposeOnly: true };
    await expect(saveSettings(env.ctx, orgId, mcp, { provider: "off" })).rejects.toThrow(/AI assistants/);
  });

  test("publishable and malformed keys are rejected before anything is stored", async () => {
    const pk = await owner.json("PUT", `${base()}/online-payments`, {
      provider: "stripe",
      secret_key: `${"pk_"}test_abcdefghijklmnopqrstuvwxyz`,
    });
    expect(pk.status).toBe(422);
    expect(pk.body.error.message).toContain("publishable");
    const junk = await owner.json("PUT", `${base()}/online-payments`, {
      provider: "stripe",
      secret_key: "hello",
    });
    expect(junk.status).toBe(422);
    const revoked = await owner.json("PUT", `${base()}/online-payments`, {
      provider: "stripe",
      secret_key: `${"sk_"}test_revokedrevokedrevoked`,
    });
    expect(revoked.status).toBe(422);
    expect(revoked.body.error.code).toBe("provider_key_rejected");
    expect((await owner.json("GET", `${base()}/online-payments`)).body.provider).toBe("off");
  });

  test("owner sets up Stripe: key checked, webhook registered, accounts created, secrets never returned", async () => {
    const body = await setUpStripe({ online_pay_default: false });
    expect(body).toMatchObject({
      provider: "stripe",
      secret_key_set: true,
      webhook_secret_set: true,
      webhook_mode: "registered",
      livemode: false,
      account_name: "Test Studio",
      methods: ["card", "us_bank_account"],
      warning: null,
    });
    expect(fake.webhooks.at(-1)!.url).toBe(
      `https://books.example.com/api/v1/webhooks/payments/stripe/${orgId}`,
    );
    const raw = JSON.stringify(body);
    expect(raw).not.toContain(KEY);
    expect(raw).not.toContain(WHSEC);
    const accounts = (await owner.json("GET", `${base()}/accounts`)).body.data;
    const clearing = accounts.find((a: any) => a.id === body.clearing_account_id);
    expect(clearing).toMatchObject({ code: "1090", name: "Stripe Clearing", type: "asset" });
    // The template already has Bank and Merchant Fees; it is reused.
    expect(body.fee_account_id).toBe(acct["6300"]);
    const orgView = (await keeper.json("GET", base())).body.settings;
    expect(orgView).toMatchObject({ payment_provider: "stripe", payment_livemode: false });
    expect(JSON.stringify(orgView)).not.toContain(KEY);

    // Saving again without a key keeps the stored key and endpoint.
    const again = await owner.json("PUT", `${base()}/online-payments`, {
      provider: "stripe",
      online_pay_default: true,
    });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      secret_key_set: true,
      webhook_mode: "registered",
      online_pay_default: true,
    });
    expect(fake.webhooks.length).toBe(1);
    await owner.json("PUT", `${base()}/online-payments`, { provider: "stripe", online_pay_default: false });
  });

  test("the key and webhook secret stay out of the audit log and the export", async () => {
    const rows = await (await db()).select().from(org.auditLog).all();
    const audit = JSON.stringify(rows);
    expect(rows.some((r) => r.action === "online_payments.update")).toBe(true);
    expect(audit).not.toContain(KEY);
    expect(audit).not.toContain(WHSEC);
    const { bytes } = await exportOrgBytes(env.ctx, orgId);
    const files = readZip(bytes);
    const settings = new TextDecoder().decode(files["tables/org_settings.jsonl"]!);
    expect(JSON.parse(settings.trim()).payment_credentials_enc).toBeNull();
    for (const f of Object.values(files)) {
      const text = new TextDecoder().decode(f);
      expect(text).not.toContain(KEY);
      expect(text).not.toContain(WHSEC);
    }
    // The stored value is encrypted.
    const s = await (await db()).select().from(org.orgSettings).get();
    expect(s!.paymentCredentialsEnc).toStartWith("enc:v1:");
  });

  test("Test connection checks the stored key", async () => {
    const r = await owner.json("POST", `${base()}/online-payments/test`, {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ account_name: "Test Studio", livemode: false });
    // Every permission is listed, and each chosen method's status.
    expect(r.body.permissions.map((p: any) => p.name)).toEqual(PERMISSIONS);
    expect(r.body.methods).toEqual([
      { type: "card", status: "active", detail: null },
      { type: "us_bank_account", status: "active", detail: null },
    ]);
  });
});

describe(`pay links (${DB_MODE})`, () => {
  test("finalizing with online payment on gives a pay link; drafts have none", async () => {
    const draft = await newInvoice(40_000, { online_pay_enabled: true });
    expect(draft).toMatchObject({ online_payment_enabled: true, pay_url: null });
    const fin = await owner.json("POST", `${base()}/invoices/${draft.id}/finalize`, {});
    expect(fin.body.invoice.pay_url).toStartWith(`https://books.example.com/pay/${orgId}/`);
    // Only the token's hash is stored.
    const row = await (await db()).select().from(org.invoices).where(eq(org.invoices.id, draft.id)).get();
    const token = fin.body.invoice.pay_url.split("/").at(-1);
    expect(row!.payTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(token);
    const off = await newInvoice(10_000);
    expect(off.online_payment_enabled).toBe(false);
  });

  test("an invoice still waiting for review, a void one, and a paid one create no session", async () => {
    const before = fake.created.length;
    // At the review threshold the invoice waits in the queue and stays a draft.
    const big = await newInvoice(300_000, { online_pay_enabled: true });
    await owner.json("POST", `${base()}/invoices/${big.id}/finalize`, {});
    const bigRow = await (await db()).select().from(org.invoices).where(eq(org.invoices.id, big.id)).get();
    expect(bigRow!.status).toBe("draft");
    const waiting = await visit(payUrl(env.ctx, orgId, bigRow!));
    expect(waiting.status).toBe(404);
    const html = await waiting.text();
    expect(html).toContain("This payment link isn&#39;t available");
    expect(html).toContain("Pay Co");
    expect(html).not.toContain("<script");

    const v = await openInvoice(20_000);
    await owner.json("POST", `${base()}/invoices/${v.id}/void`, {});
    expect((await visit(v.pay_url)).status).toBe(404);

    const p = await openInvoice(15_000);
    await owner.json("POST", `${base()}/payments`, {
      direction: "received",
      contact_id: customer,
      date: "2026-03-05",
      amount: 15_000,
      account_id: acct["1000"],
      applications: [{ document_id: p.id, amount: 15_000 }],
    });
    const paid = await visit(p.pay_url);
    expect(paid.status).toBe(200);
    expect(await paid.text()).toContain("This invoice is paid");
    expect(fake.created.length).toBe(before);
  });

  test("unknown orgs and tokens get the same generic page", async () => {
    for (const path of [
      `/pay/${orgId}/${"x".repeat(43)}`,
      `/pay/nope/${"x".repeat(43)}`,
      `/pay/${orgId}/short`,
    ]) {
      const r = await anon(env).req("GET", path);
      expect(r.status).toBe(404);
      const html = await r.text();
      expect(html).toContain("This payment link isn&#39;t available");
      expect(html).not.toContain("Pay Co");
    }
  });

  test("an open invoice redirects to Checkout for the balance due; a partial payment makes the next session the remainder", async () => {
    const inv = await openInvoice(50_000);
    const s1 = await checkout(inv);
    const first = fake.created.at(-1)!;
    expect(first).toMatchObject({ amount: 50_000, methods: ["card", "us_bank_account"], currency: "USD" });
    expect(first.successUrl).toBe(`${inv.pay_url}?return=success`);
    expect((await getInvoice(inv.id)).pay_link_opened_at).not.toBeNull();
    // Opening again reuses the open session.
    expect(await checkout(inv)).toBe(s1);
    expect(fake.created.at(-1)).toBe(first);

    await owner.json("POST", `${base()}/payments`, {
      direction: "received",
      contact_id: customer,
      date: "2026-03-05",
      amount: 20_000,
      account_id: acct["1000"],
      applications: [{ document_id: inv.id, amount: 20_000 }],
    });
    const s2 = await checkout(inv);
    expect(s2).not.toBe(s1);
    expect(fake.created.at(-1)!.amount).toBe(30_000);
    // The customer is created in Stripe once.
    expect(fake.customers.filter((c) => c === customer).length).toBe(1);
  });

  test("a credit memo lowers the next session to the net balance; a fully credited invoice shows paid", async () => {
    const inv = await openInvoice(50_000);
    const memo = await owner.json("POST", `${base()}/invoices/${inv.id}/credit-memos`, {
      date: "2026-03-05",
      amount: 20_000,
    });
    expect(memo.body.invoice.balance_due).toBe(30_000);
    await checkout(memo.body.invoice);
    expect(fake.created.at(-1)!.amount).toBe(30_000);
    await owner.json("POST", `${base()}/invoices/${inv.id}/credit-memos`, {
      date: "2026-03-06",
      amount: 30_000,
    });
    expect((await getInvoice(inv.id)).status).toBe("paid");
    const before = fake.created.length;
    const page = await visit(inv.pay_url);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("paid");
    expect(fake.created.length).toBe(before);
  });

  test("a replaced session is closed, and one paid meanwhile is recorded instead of replaced", async () => {
    const inv = await openInvoice(40_000);
    const s1 = await checkout(inv);
    const pay = (date: string, amount: number) =>
      owner.json("POST", `${base()}/payments`, {
        direction: "received",
        contact_id: customer,
        date,
        amount,
        account_id: acct["1000"],
        applications: [{ document_id: inv.id, amount }],
      });
    await pay("2026-03-05", 10_000);
    const s2 = await checkout(inv);
    expect(s2).not.toBe(s1);
    // The first session can't be paid any more.
    expect((await fake.getSession(s1)).kind).toBe("expired");
    const created = fake.created.length;

    // The customer paid the second session in a tab left open, and no webhook arrived. A manual
    // payment then changes the balance; opening the link records the online payment (an
    // overpayment now, so it waits for review) instead of offering a third session.
    fake.pay(s2, { gross: 30_000, fee: 900, balanceTxnId: "txn_replaced" });
    await pay("2026-03-06", 1_000);
    const r = await visit(inv.pay_url);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("processing");
    expect((await providerPayments(inv.id)).map((p) => p.providerPaymentId)).toEqual([`pi_${s2}`]);
    expect(fake.created.length).toBe(created);
  });

  test("rotating the link (owner) kills the old one", async () => {
    const inv = await openInvoice(12_000);
    expect((await keeper.json("POST", `${base()}/invoices/${inv.id}/rotate-pay-link`)).status).toBe(403);
    const r = await owner.json("POST", `${base()}/invoices/${inv.id}/rotate-pay-link`);
    expect(r.status).toBe(200);
    expect(r.body.pay_url).not.toBe(inv.pay_url);
    expect((await visit(inv.pay_url)).status).toBe(404);
    expect((await visit(r.body.pay_url)).status).toBe(303);
    const audit = await (await db())
      .select()
      .from(org.auditLog)
      .where(and(eq(org.auditLog.targetId, inv.id), eq(org.auditLog.action, "invoice.pay_link_rotate")))
      .all();
    expect(audit.length).toBe(1);
  });

  test("turning online payment on for a finalized invoice issues its link", async () => {
    const inv = await newInvoice(9_000);
    await owner.json("POST", `${base()}/invoices/${inv.id}/finalize`, {});
    expect((await getInvoice(inv.id)).pay_url).toBeNull();
    const r = await keeper.json("POST", `${base()}/invoices/${inv.id}/online-pay`, { enabled: true });
    expect(r.status).toBe(200);
    expect(r.body.pay_url).toStartWith("https://books.example.com/pay/");
    expect((await visit(r.body.pay_url)).status).toBe(303);
    const off = await keeper.json("POST", `${base()}/invoices/${inv.id}/online-pay`, { enabled: false });
    expect(off.body.pay_url).toBeNull();
    expect((await visit(r.body.pay_url)).status).toBe(404);
  });
});

describe(`recording payments (${DB_MODE})`, () => {
  test("a bad signature gets 401 and stores nothing", async () => {
    const body = JSON.stringify({
      id: "evt_bad",
      type: "checkout.session.completed",
      data: { object: { id: "cs" } },
    });
    for (const sig of [
      undefined,
      signed(body, `${"whsec_"}someoneelsessecret`),
      signed(body, WHSEC, 1_000_000),
    ]) {
      expect((await deliver(body, sig)).status).toBe(401);
    }
    const stored = await (await db())
      .select()
      .from(org.providerEvents)
      .where(eq(org.providerEvents.eventId, "evt_bad"))
      .all();
    expect(stored.length).toBe(0);
  });

  test("card payment: payment into clearing, fee Dr fee / Cr clearing, invoice paid", async () => {
    const s = await (await db()).select().from(org.orgSettings).get();
    const clearingBefore = await postedBalance(s!.paymentClearingAccountId!);
    const feeBefore = await postedBalance(s!.paymentFeeAccountId!);
    const inv = await openInvoice(100_000);
    const sid = await checkout(inv);
    fake.pay(sid, { gross: 100_000, fee: 2_930, balanceTxnId: "txn_1" });
    const { res, id } = await webhook("checkout.session.completed", sid);
    expect(res.status).toBe(200);
    await settle();

    const after = await getInvoice(inv.id);
    expect(after).toMatchObject({ status: "paid", balance_due: 0, online_pay_status: null });
    const pp = await providerPayments(inv.id);
    expect(pp.length).toBe(1);
    expect(pp[0]).toMatchObject({
      gross: 100_000,
      fee: 2_930,
      methodType: "card",
      providerPaymentId: `pi_${sid}`,
    });
    const payment = (await owner.json("GET", `${base()}/payments/${pp[0]!.paymentId}`)).body;
    expect(payment).toMatchObject({
      account_id: s!.paymentClearingAccountId,
      method: "stripe",
      reference: `pi_${sid}`,
      entry_status: "posted",
    });
    const payEntry = (await owner.json("GET", `${base()}/entries/${payment.entry_id}`)).body;
    expect(payEntry.created_by_actor).toBe("integration");
    const fee = (await owner.json("GET", `${base()}/entries/${pp[0]!.feeEntryId}`)).body;
    expect(fee).toMatchObject({ status: "posted", source_type: "payment_fee", source_id: payment.id });
    expect(fee.memo).toBe(`Stripe fee, invoice ${inv.number}`);
    expect(fee.lines.map((l: any) => [l.account_id, l.amount])).toEqual([
      [s!.paymentFeeAccountId, 2_930],
      [s!.paymentClearingAccountId, -2_930],
    ]);
    expect((await postedBalance(s!.paymentClearingAccountId!)) - clearingBefore).toBe(100_000 - 2_930);
    expect((await postedBalance(s!.paymentFeeAccountId!)) - feeBefore).toBe(2_930);
    const ev = await (await db())
      .select()
      .from(org.providerEvents)
      .where(eq(org.providerEvents.eventId, id))
      .get();
    expect(ev).toMatchObject({ result: "recorded" });
    expect(ev!.processedAt).not.toBeNull();
  });

  test("a duplicate delivery and a second event for the same payment record once", async () => {
    const inv = await openInvoice(25_000);
    const sid = await checkout(inv);
    const paid = fake.pay(sid, { gross: 25_000, fee: 755 });
    const first = await webhook("checkout.session.completed", sid);
    const dup = await webhook("checkout.session.completed", sid, { id: first.id });
    expect(((await dup.res.json()) as any).action).toBe("duplicate");
    await webhook("payment_intent.succeeded", paid.paymentId);
    await settle();
    expect((await providerPayments(inv.id)).length).toBe(1);
    const events = await (await db())
      .select()
      .from(org.providerEvents)
      .where(eq(org.providerEvents.eventId, first.id))
      .all();
    expect(events.length).toBe(1);
    expect((await getInvoice(inv.id)).status).toBe("paid");
  });

  test("webhook, polling, and the customer's return together record once", async () => {
    const inv = await openInvoice(33_000);
    const sid = await checkout(inv);
    fake.pay(sid, { gross: 33_000, fee: 987 });
    const [ret] = await Promise.all([
      visit(inv.pay_url, "?return=success"),
      webhook("checkout.session.completed", sid),
      pollPayments(env.ctx, orgId),
      pollPayments(env.ctx, orgId),
    ]);
    await settle();
    expect(ret.status).toBe(200);
    expect(await ret.text()).toContain("This invoice is paid");
    expect((await providerPayments(inv.id)).length).toBe(1);
    const payments = await (await db())
      .select()
      .from(org.payments)
      .where(eq(org.payments.reference, `pi_${sid}`))
      .all();
    expect(payments.length).toBe(1);
    const fees = await (await db())
      .select()
      .from(org.journalEntries)
      .where(
        and(
          eq(org.journalEntries.sourceType, "payment_fee"),
          eq(org.journalEntries.sourceId, payments[0]!.id),
        ),
      )
      .all();
    expect(fees.length).toBe(1);
  });

  test("the success return records without webhooks", async () => {
    const inv = await openInvoice(8_000);
    const sid = await checkout(inv);
    fake.pay(sid, { gross: 8_000, fee: 262 });
    const ret = await visit(inv.pay_url, "?return=success");
    expect(await ret.text()).toContain("This invoice is paid");
    expect((await getInvoice(inv.id)).status).toBe("paid");
  });

  test("processing, then succeeded: the invoice shows processing, then the payment and fee post", async () => {
    const inv = await openInvoice(60_000);
    const sid = await checkout(inv);
    fake.set(sid, "payment_processing");
    await webhook("checkout.session.completed", sid);
    await settle();
    expect((await getInvoice(inv.id)).online_pay_status).toBe("processing");
    const page = await visit(inv.pay_url);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("processing");
    expect((await providerPayments(inv.id)).length).toBe(0);

    fake.pay(sid, { gross: 60_000, fee: 480, methodType: "us_bank_account" });
    await webhook("checkout.session.async_payment_succeeded", sid);
    await settle();
    const after = await getInvoice(inv.id);
    expect(after).toMatchObject({ status: "paid", online_pay_status: null });
    const pp = await providerPayments(inv.id);
    expect(pp[0]).toMatchObject({ fee: 480, methodType: "us_bank_account" });
    const payment = (await owner.json("GET", `${base()}/payments/${pp[0]!.paymentId}`)).body;
    expect(payment.memo).toContain("ACH Direct Debit");
  });

  test("a failed payment records nothing and clears the status", async () => {
    const inv = await openInvoice(45_000);
    const sid = await checkout(inv);
    fake.set(sid, "payment_processing");
    await webhook("checkout.session.completed", sid);
    await settle();
    fake.set(sid, "payment_failed");
    await webhook("checkout.session.async_payment_failed", sid);
    await settle();
    const after = await getInvoice(inv.id);
    expect(after).toMatchObject({ status: "sent", online_pay_status: null, balance_due: 45_000 });
    expect((await providerPayments(inv.id)).length).toBe(0);
    const row = await (await db()).select().from(org.invoices).where(eq(org.invoices.id, inv.id)).get();
    expect(row!.paySessionId).toBeNull();
    const notes = await (await db())
      .select()
      .from(org.auditLog)
      .where(and(eq(org.auditLog.targetId, inv.id), eq(org.auditLog.action, "invoice.online_payment_failed")))
      .all();
    expect(notes.length).toBe(1);
    // The customer can try again with a fresh session.
    expect(await checkout(inv)).not.toBe(sid);
  });

  test("an overpayment waits for review; the balance is applied only when approved", async () => {
    const inv = await openInvoice(10_000);
    const sid = await checkout(inv);
    fake.pay(sid, { gross: 12_000, fee: 380 });
    await webhook("checkout.session.completed", sid);
    await settle();
    expect((await getInvoice(inv.id)).status).toBe("sent");
    const pp = await providerPayments(inv.id);
    expect(pp.length).toBe(1);
    const review = (await owner.json("GET", `${base()}/review?status=pending`)).body.data;
    const item = review.find((r: any) => r.reason.startsWith("Overpayment") && r.reason.includes(inv.number));
    expect(item).toBeDefined();
    // The fee waits too.
    const fee = (await owner.json("GET", `${base()}/entries/${pp[0]!.feeEntryId}`)).body;
    expect(fee.status).toBe("pending_review");
    const ok = await owner.json("POST", `${base()}/review/${item.id}/approve`, {});
    expect(ok.status).toBe(200);
    const after = await getInvoice(inv.id);
    expect(after.status).toBe("paid");
    const payment = (await owner.json("GET", `${base()}/payments/${pp[0]!.paymentId}`)).body;
    expect(payment).toMatchObject({ amount: 12_000, applied: 10_000, unapplied: 2_000 });
  });

  test("a payment for an unknown or already paid invoice goes to review", async () => {
    // Already paid: the customer paid the same invoice twice.
    const inv = await openInvoice(7_000);
    const s1 = await checkout(inv);
    fake.pay(s1, { gross: 7_000, fee: 233 });
    await webhook("checkout.session.completed", s1);
    await settle();
    expect((await getInvoice(inv.id)).status).toBe("paid");
    fake.sessions.set("cs_twice", {
      ...(fake.sessions.get(s1) as Paid),
      sessionId: "cs_twice",
      paymentId: "pi_twice",
    });
    await webhook("checkout.session.completed", "cs_twice");
    // Unknown invoice: the session names an invoice this org doesn't have.
    fake.sessions.set("cs_unknown", {
      ...(fake.sessions.get(s1) as Paid),
      sessionId: "cs_unknown",
      paymentId: "pi_unknown",
      invoiceId: "01HZZZZZZZZZZZZZZZZZZZZZZZ",
      customerId: `cus_${customer}`,
    });
    await webhook("checkout.session.completed", "cs_unknown");
    await settle();
    const review = (await owner.json("GET", `${base()}/review?status=pending`)).body.data;
    expect(review.some((r: any) => r.reason.includes(`Invoice ${inv.number} is already paid`))).toBe(true);
    expect(review.some((r: any) => r.reason.includes("doesn't match an invoice"))).toBe(true);
    const unknown = await (await db())
      .select()
      .from(org.providerPayments)
      .where(eq(org.providerPayments.providerPaymentId, "pi_unknown"))
      .get();
    expect(unknown).toMatchObject({ invoiceId: null, gross: 7_000 });
  });

  test("refunds and disputes of payments Cosimo didn't record post nothing", async () => {
    const entriesBefore = (await (
      await db()
    )
      .select({ n: sql<number>`count(*)` })
      .from(org.journalEntries)
      .get())!.n;
    fake.refunds.push({
      id: "re_other",
      paymentIntentId: "pi_not_cosimos",
      amount: 1_000,
      status: "succeeded",
      created: "2026-03-05",
    });
    fake.disputes.set("dp_other", [
      {
        balanceTxnId: "txn_dp_other",
        disputeId: "dp_other",
        paymentIntentId: "pi_not_cosimos",
        kind: "withdrawal",
        amount: 1_000,
        fee: 1_500,
        created: "2026-03-05",
      },
    ]);
    const a = await webhook("charge.refunded", "ch_other", { object: { payment_intent: "pi_not_cosimos" } });
    const b = await webhook("charge.dispute.funds_withdrawn", "dp_other");
    // A refund of a charge without a payment intent isn't from a checkout.
    const c = await webhook("charge.refunded", "ch_plain");
    await settle();
    const rows = await (await db())
      .select()
      .from(org.providerEvents)
      .where(inArray(org.providerEvents.eventId, [a.id, b.id, c.id]))
      .all();
    expect(rows.map((r) => r.result)).toEqual(["ignored", "ignored", "ignored"]);
    const entriesAfter = (await (
      await db()
    )
      .select({ n: sql<number>`count(*)` })
      .from(org.journalEntries)
      .get())!.n;
    expect(entriesAfter).toBe(entriesBefore);
    const adjustments = await (await db()).select().from(org.providerAdjustments).all();
    expect(adjustments.length).toBe(0);
  });
});

describe(`polling job (${DB_MODE})`, () => {
  const job = () => registeredJobs().find((j) => j.name === "payments.poll")!;

  test("due every 6 hours with a webhook, every 15 minutes without, never without a provider", async () => {
    const now = new Date();
    const ago = (min: number) => new Date(now.getTime() - min * 60_000);
    expect(await job().due(now, ago(20), env.ctx, orgId)).toBe(false);
    expect(await job().due(now, ago(6 * 60), env.ctx, orgId)).toBe(true);
    const other = await createOrg(env, owner, "No Payments Co");
    expect(await job().due(now, null, env.ctx, other)).toBe(false);
  });

  test("records paid sessions, retries failed events, and posts fees that settled later", async () => {
    const inv = await openInvoice(52_000);
    const sid = await checkout(inv);
    // A bank debit: paid, but the fee isn't known yet.
    const paid = fake.pay(sid, { gross: 52_000, fee: null, methodType: "us_bank_account" });
    const r1 = await (env.ctx.services.scheduler as Scheduler).runJob(job(), orgId);
    expect(r1.status).toBe("ok");
    const pp = await providerPayments(inv.id);
    expect(pp[0]).toMatchObject({ fee: null, feeEntryId: null });
    expect((await getInvoice(inv.id)).status).toBe("paid");

    fake.fees.set(paid.paymentId, { fee: 500, balanceTxnId: "txn_later" });
    const r2 = await (env.ctx.services.scheduler as Scheduler).runJob(job(), orgId);
    expect(r2.detail).toContain("1 fee(s) posted");
    const after = await providerPayments(inv.id);
    expect(after[0]).toMatchObject({ fee: 500, balanceTxnId: "txn_later" });
    const fee = (await owner.json("GET", `${base()}/entries/${after[0]!.feeEntryId}`)).body;
    expect(fee).toMatchObject({ status: "posted", source_type: "payment_fee", total: 500 });

    // An event whose processing failed (the session wasn't there yet) is retried by the job.
    const inv2 = await openInvoice(6_000);
    const s2 = await checkout(inv2);
    const saved = fake.sessions.get(s2)!;
    fake.sessions.delete(s2);
    const { id } = await webhook("checkout.session.completed", s2);
    await settle();
    const failed = await (await db())
      .select()
      .from(org.providerEvents)
      .where(eq(org.providerEvents.eventId, id))
      .get();
    expect(failed).toMatchObject({ result: "error", processedAt: null });
    fake.sessions.set(s2, saved);
    fake.pay(s2, { gross: 6_000, fee: 204 });
    fake.events.set(id, { id, type: "checkout.session.completed", kind: "session", sessionId: s2 });
    // Drop the stored session so only the event retry can find the payment.
    await (await env.ctx.orgs.mustOpen(orgId)).write((tx) =>
      tx.update(org.invoices).set({ paySessionId: null }).where(eq(org.invoices.id, inv2.id)),
    );
    await (env.ctx.services.scheduler as Scheduler).runJob(job(), orgId);
    const retried = await (await db())
      .select()
      .from(org.providerEvents)
      .where(eq(org.providerEvents.eventId, id))
      .get();
    expect(retried).toMatchObject({ result: "recorded" });
    expect((await getInvoice(inv2.id)).status).toBe("paid");
  });
});

describe(`PDF and email (${DB_MODE})`, () => {
  async function pdfLinks(invoiceId: string) {
    const res = await owner.req("GET", `${base()}/invoices/${invoiceId}/pdf`);
    const doc = await PDFDocument.load(new Uint8Array(await res.arrayBuffer()));
    const uris: string[] = [];
    for (const page of doc.getPages()) {
      const annots = page.node.lookupMaybe(PDFName.of("Annots"), PDFArray);
      for (let i = 0; i < (annots?.size() ?? 0); i++) {
        const a = annots!.lookup(i, PDFDict);
        const action = a.lookupMaybe(PDFName.of("A"), PDFDict);
        const uri = action?.lookupMaybe(PDFName.of("URI"), PDFString);
        if (uri) uris.push(uri.decodeText());
      }
    }
    return uris;
  }

  test("the PDF has a clickable pay link and the email says Pay online", async () => {
    const inv = await openInvoice(18_000);
    expect(await pdfLinks(inv.id)).toContain(inv.pay_url);
    const sent = await owner.json("POST", `${base()}/invoices/${inv.id}/send`, {});
    expect(sent.status).toBe(200);
    const m = mail.at(-1)!;
    expect(m.text).toContain(`Pay online: ${inv.pay_url}`);
    expect(m.text!.indexOf("Pay online")).toBeLessThan(m.text!.indexOf("Thank you"));
  });

  test("an invoice under $0.50 has no pay link in the view, the PDF, or the email", async () => {
    const inv = await openInvoice(40);
    expect(inv).toMatchObject({ online_payment_enabled: true, pay_url: null, balance_due: 40 });
    expect(await pdfLinks(inv.id)).toEqual([]);
    await owner.json("POST", `${base()}/invoices/${inv.id}/send`, {});
    expect(mail.at(-1)!.text).not.toContain("Pay online");
  });

  test("payment link mode prints the URL entered on the invoice", async () => {
    await owner.json("PUT", `${base()}/online-payments`, { provider: "manual_link" });
    // Leaving Stripe removes the registered endpoint and the stored key.
    expect(fake.deletedWebhooks.length).toBeGreaterThan(0);
    const g = (await owner.json("GET", `${base()}/online-payments`)).body;
    expect(g).toMatchObject({ provider: "manual_link", secret_key_set: false });
    const bad = await owner.json("POST", `${base()}/invoices`, {
      customer_id: customer,
      issue_date: "2026-03-01",
      manual_pay_url: "javascript:alert(1)",
      lines: [{ description: "X", unit_price: 100, account_id: acct["4000"] }],
    });
    expect(bad.status).toBe(400);
    const inv = await newInvoice(5_000, { manual_pay_url: "https://pay.example.com/inv-42" });
    await owner.json("POST", `${base()}/invoices/${inv.id}/finalize`, {});
    const view = await getInvoice(inv.id);
    expect(view).toMatchObject({ manual_pay_url: "https://pay.example.com/inv-42", pay_url: null });
    expect(await pdfLinks(inv.id)).toEqual(["https://pay.example.com/inv-42"]);
    await owner.json("POST", `${base()}/invoices/${inv.id}/send`, {});
    expect(mail.at(-1)!.text).toContain("Pay online: https://pay.example.com/inv-42");
    await setUpStripe();
  });
});

/** Deliver a webhook whose object is given in full (charge events carry more than an ID). */
async function webhookObject(type: string, object: Record<string, unknown>, opts: { id?: string } = {}) {
  const id = opts.id ?? `evt_${++evt}`;
  const body = JSON.stringify({ id, type, data: { object } });
  return { res: await deliver(body, signed(body)), id };
}

async function invoiceRow(id: string) {
  return (await (await db()).select().from(org.invoices).where(eq(org.invoices.id, id)).get())!;
}

async function feeEntries(paymentId: string) {
  return (await db())
    .select()
    .from(org.journalEntries)
    .where(and(eq(org.journalEntries.sourceType, "payment_fee"), eq(org.journalEntries.sourceId, paymentId)))
    .all();
}

describe(`setup check (${DB_MODE})`, () => {
  test("a key without the refund, dispute, and payout permissions saves with a warning that payments still work", async () => {
    fake.deniedPermissions = new Set(["Refunds: Read", "Payouts: Read"]);
    try {
      const body = await setUpStripe();
      expect(body.setup_check.missing).toEqual(["Refunds: Read", "Payouts: Read"]);
      expect(body.warning).toContain("missing Refunds: Read, Payouts: Read");
      expect(body.warning).toContain("can't propose entries for refunds and disputes");
      expect(body.warning).not.toContain("customers can't pay online");
    } finally {
      fake.deniedPermissions = new Set();
      await setUpStripe();
    }
  });

  test("a missing permission saves, with a warning that is stored and shown", async () => {
    fake.deniedPermissions = new Set(["Customers: Write", "Checkout Sessions: Write"]);
    try {
      const body = await setUpStripe();
      expect(body.provider).toBe("stripe");
      expect(body.warning).toContain("missing permissions: Customers: Write, Checkout Sessions: Write");
      expect(body.setup_check).toMatchObject({
        missing: ["Customers: Write", "Checkout Sessions: Write"],
        inactive_methods: [],
        unknown_methods: [],
      });
      const g = (await owner.json("GET", `${base()}/online-payments`)).body;
      expect(g.setup_check.missing).toEqual(["Customers: Write", "Checkout Sessions: Write"]);
      const t = (await owner.json("POST", `${base()}/online-payments/test`, {})).body;
      expect(t.permissions.find((p: any) => p.name === "Customers: Write")).toMatchObject({ ok: false });
    } finally {
      fake.deniedPermissions = new Set();
    }
    const fixed = await setUpStripe();
    expect(fixed.warning).toBeNull();
    expect(fixed.setup_check.missing).toEqual([]);
  });

  test("an inactive method is reported and left out of checkouts until a check passes it", async () => {
    fake.methodStatus = { customer_balance: "inactive" };
    const body = await setUpStripe({ methods: ["card", "customer_balance"] });
    expect(body.warning).toContain("Not active in Stripe: Bank Transfers");
    expect(body.setup_check.inactive_methods).toEqual(["customer_balance"]);
    // The owner's choice is kept.
    expect(body.methods).toEqual(["card", "customer_balance"]);
    const inv = await openInvoice(11_000);
    await checkout(inv);
    expect(fake.created.at(-1)!.methods).toEqual(["card"]);

    // Activated in Stripe; Test connection sees it and checkouts offer it again.
    fake.methodStatus = {};
    const t = (await owner.json("POST", `${base()}/online-payments/test`, {})).body;
    expect(t.methods).toEqual([
      { type: "card", status: "active", detail: null },
      { type: "customer_balance", status: "active", detail: null },
    ]);
    expect((await owner.json("GET", `${base()}/online-payments`)).body.setup_check.inactive_methods).toEqual(
      [],
    );
    const inv2 = await openInvoice(12_000);
    await checkout(inv2);
    expect(fake.created.at(-1)!.methods).toEqual(["card", "customer_balance"]);
    await setUpStripe();
  });

  test("without Account: Read the methods show as unknown, with no warning", async () => {
    fake.accountReadDenied = true;
    try {
      const body = await setUpStripe();
      expect(body.warning).toBeNull();
      expect(body.setup_check.unknown_methods).toEqual(["card", "us_bank_account"]);
      const t = (await owner.json("POST", `${base()}/online-payments/test`, {})).body;
      expect(t.methods[0]).toMatchObject({ type: "card", status: "unknown" });
      expect(t.methods[0].detail).toContain("Account: Read");
    } finally {
      fake.accountReadDenied = false;
    }
    expect((await setUpStripe()).setup_check.unknown_methods).toEqual([]);
  });
});

describe(`pay-link failures (${DB_MODE})`, () => {
  test("a failed create is shown on the invoice and in settings; the retry uses a new key; success clears it", async () => {
    const inv = await openInvoice(21_000);
    fake.failNext.push(
      new ProviderError(
        "Stripe: The provided key 'rk_test_****wxyz' does not have the required permissions for this endpoint on account 'acct_1Example'. See https://docs.example.com/keys (request req_Example123)",
        403,
        "more_permissions_required",
      ),
    );
    const res = await visit(inv.pay_url);
    expect(res.status).toBe(503);
    const html = await res.text();
    expect(html).toContain("Online payment isn&#39;t working right now");
    expect(html).toMatch(/Reference: [\w-]+/);
    const failedKey = fake.attempts.at(-1)!.idempotencyKey;

    const row = await invoiceRow(inv.id);
    expect(row.payAttempt).toBe(1);
    expect(row.payErrorAt).not.toBeNull();
    for (const leak of ["acct_", "req_", "https://", "rk_test_"]) expect(row.payError).not.toContain(leak);
    expect(row.payError).toContain("does not have the required permissions");
    const view = await getInvoice(inv.id);
    expect(view.pay_error).toBe(row.payError);
    expect(view.pay_error_at).toBe(row.payErrorAt);
    const settings = (await owner.json("GET", `${base()}/online-payments`)).body;
    expect(settings.last_pay_error).toMatchObject({
      invoice_id: inv.id,
      number: inv.number,
      message: row.payError,
    });

    // Fixed in Stripe: the next open gets through, with a key Stripe hasn't seen.
    await checkout(inv);
    const okKey = fake.created.at(-1)!.idempotencyKey;
    expect(okKey).not.toBe(failedKey);
    expect(failedKey).toEndWith("-0");
    expect(okKey).toEndWith("-1");
    const after = await getInvoice(inv.id);
    expect(after).toMatchObject({ pay_error: null, pay_error_at: null });
    // A double click still reuses the session rather than creating another.
    const n = fake.attempts.length;
    await checkout(inv);
    expect(fake.attempts.length).toBe(n);
  });

  test("a method Stripe rejects is dropped once, recorded, and left out of later checkouts", async () => {
    fake.inactive = new Set(["us_bank_account"]);
    try {
      const inv = await openInvoice(22_000);
      const n = fake.attempts.length;
      await checkout(inv);
      const [first, retry] = fake.attempts.slice(n);
      expect(fake.attempts.length - n).toBe(2);
      expect(first!.methods).toEqual(["card", "us_bank_account"]);
      expect(retry!.methods).toEqual(["card"]);
      expect(retry!.idempotencyKey).toBe(`${first!.idempotencyKey}-without-us_bank_account`);
      const view = await getInvoice(inv.id);
      expect(view.pay_error).toBe(
        "Stripe rejected ACH Direct Debit; the customer was offered the other methods.",
      );
      const settings = (await owner.json("GET", `${base()}/online-payments`)).body;
      expect(settings.setup_check.inactive_methods).toEqual(["us_bank_account"]);
      expect(settings.methods).toEqual(["card", "us_bank_account"]);

      // A check that can't read the account doesn't clear what the checkout showed.
      fake.accountReadDenied = true;
      await owner.json("POST", `${base()}/online-payments/test`, {});
      fake.accountReadDenied = false;
      const kept = (await owner.json("GET", `${base()}/online-payments`)).body.setup_check;
      expect(kept).toMatchObject({ inactive_methods: ["us_bank_account"], unknown_methods: ["card"] });

      // The next invoice goes straight to card.
      const inv2 = await openInvoice(23_000);
      const m = fake.attempts.length;
      await checkout(inv2);
      expect(fake.attempts.length - m).toBe(1);
      expect(fake.attempts.at(-1)!.methods).toEqual(["card"]);
    } finally {
      fake.inactive = new Set();
    }
    await setUpStripe();
  });

  test("when every method is rejected it stops after one retry and shows the error", async () => {
    fake.inactive = new Set(["card", "us_bank_account"]);
    try {
      const inv = await openInvoice(24_000);
      const n = fake.attempts.length;
      expect((await visit(inv.pay_url)).status).toBe(503);
      expect(fake.attempts.length - n).toBe(2);
      const row = await invoiceRow(inv.id);
      // Card was dropped; the retry's error (the other method) is what the owner sees.
      expect(row.payError).toContain("payment method type provided: us_bank_account is invalid");
      expect(row.payAttempt).toBe(1);
    } finally {
      fake.inactive = new Set();
    }
    await setUpStripe();
  });

  test("a saved customer missing from this Stripe account is recreated, and the create retried once", async () => {
    const inv = await openInvoice(25_500);
    await checkout(inv);
    const old = `cus_${customer}`;
    expect(fake.created.at(-1)!.customerId).toBe(old);

    // The key was switched to another account or mode, where that customer doesn't exist.
    fake.missingCustomers.add(old);
    const inv2 = await openInvoice(26_000);
    const n = fake.attempts.length;
    await checkout(inv2);
    const [first, retry] = fake.attempts.slice(n);
    expect(fake.attempts.length - n).toBe(2);
    expect(first!.customerId).toBe(old);
    expect(retry!.customerId).not.toBe(old);
    expect(retry!.idempotencyKey).not.toBe(first!.idempotencyKey);
    expect(fake.customerKeys.at(-1)).toMatch(new RegExp(`^cosimo-customer-${customer}-\\d+$`));
    const saved = await (await db())
      .select()
      .from(org.providerCustomers)
      .where(eq(org.providerCustomers.contactId, customer))
      .all();
    expect(saved.map((c) => c.providerCustomerId)).toEqual([retry!.customerId]);
    expect((await getInvoice(inv2.id)).pay_error).toBeNull();

    // A customer that keeps going missing is retried once, not in a loop.
    fake.allCustomersMissing = true;
    try {
      const inv3 = await openInvoice(27_000);
      const m = fake.attempts.length;
      expect((await visit(inv3.pay_url)).status).toBe(503);
      expect(fake.attempts.length - m).toBe(2);
      expect((await getInvoice(inv3.id)).pay_error).toContain("No such customer");
    } finally {
      fake.allCustomersMissing = false;
      fake.missingCustomers.clear();
    }
  });

  test("a link opened after the balance dropped under $0.50 explains, without calling Stripe", async () => {
    const inv = await openInvoice(10_000);
    await owner.json("POST", `${base()}/payments`, {
      direction: "received",
      contact_id: customer,
      date: "2026-03-05",
      amount: 9_970,
      account_id: acct["1000"],
      applications: [{ document_id: inv.id, amount: 9_970 }],
    });
    expect((await getInvoice(inv.id)).pay_url).toBeNull();
    const [attempts, reads] = [fake.attempts.length, fake.getSessionCalls];
    const res = await visit(inv.pay_url);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("below the minimum for online payment");
    expect(fake.attempts.length).toBe(attempts);
    expect(fake.getSessionCalls).toBe(reads);
  });
});

describe(`fees from charge.updated (${DB_MODE})`, () => {
  const job = () => registeredJobs().find((j) => j.name === "payments.poll")!;
  const charge = (pi: string, n: number) => ({
    id: `ch_${n}`,
    object: "charge",
    payment_intent: pi,
    balance_transaction: `txn_${n}`,
  });

  test("a payment recorded before its fee gets the fee from charge.updated, once", async () => {
    const inv = await openInvoice(30_000);
    const sid = await checkout(inv);
    const paid = fake.pay(sid, { gross: 30_000, fee: null });
    await webhook("checkout.session.completed", sid);
    await settle();
    const [pp] = await providerPayments(inv.id);
    expect(pp).toMatchObject({ fee: null, feeEntryId: null });

    // While the fee is missing, the job runs every 15 minutes even with a webhook.
    expect(await pollInterval(env.ctx, orgId)).toBe(15 * 60_000);
    const now = new Date();
    expect(await job().due(now, new Date(now.getTime() - 20 * 60_000), env.ctx, orgId)).toBe(true);

    fake.fees.set(paid.paymentId, { fee: 900, balanceTxnId: "txn_900" });
    const first = await webhookObject("charge.updated", charge(paid.paymentId, 900));
    expect(((await first.res.json()) as any).action).toBe("charge");
    // A redelivery, a second update, and the job at the same time.
    await Promise.all([
      webhookObject("charge.updated", charge(paid.paymentId, 900), { id: first.id }),
      webhookObject("charge.updated", charge(paid.paymentId, 900)),
      pollPayments(env.ctx, orgId),
    ]);
    await settle();
    const [after] = await providerPayments(inv.id);
    expect(after).toMatchObject({ fee: 900, balanceTxnId: "txn_900" });
    const fees = await feeEntries(after!.paymentId);
    expect(fees.length).toBe(1);
    expect(fees[0]).toMatchObject({ id: after!.feeEntryId, status: "posted" });
    const payment = (await owner.json("GET", `${base()}/payments/${after!.paymentId}`)).body;
    // Dated the day of the payment.
    expect(fees[0]!.date).toBe(payment.date);
    const ev = await (await db())
      .select()
      .from(org.providerEvents)
      .where(eq(org.providerEvents.eventId, first.id))
      .get();
    expect(ev).toMatchObject({ result: "recorded" });
    expect(await pollInterval(env.ctx, orgId)).toBe(6 * 3_600_000);
  });

  test("charge.updated before the payment is recorded records it with the fee", async () => {
    const inv = await openInvoice(31_000);
    const sid = await checkout(inv);
    const paid = fake.pay(sid, { gross: 31_000, fee: 930, balanceTxnId: "txn_930" });
    const { id } = await webhookObject("charge.updated", charge(paid.paymentId, 930));
    await settle();
    const [pp] = await providerPayments(inv.id);
    expect(pp).toMatchObject({ fee: 930 });
    expect((await getInvoice(inv.id)).status).toBe("paid");
    await webhook("checkout.session.completed", sid);
    await settle();
    expect((await providerPayments(inv.id)).length).toBe(1);
    expect((await feeEntries(pp!.paymentId)).length).toBe(1);
    const ev = await (await db())
      .select()
      .from(org.providerEvents)
      .where(eq(org.providerEvents.eventId, id))
      .get();
    expect(ev).toMatchObject({ result: "recorded" });
  });

  test("a failed charge.updated is retried by the job; other charges are ignored", async () => {
    const inv = await openInvoice(32_000);
    const sid = await checkout(inv);
    const paid = fake.pay(sid, { gross: 32_000, fee: 960, balanceTxnId: "txn_960" });
    // Stripe can't be reached while the event is processed.
    const saved = fake.sessions.get(sid)!;
    fake.sessions.delete(sid);
    const lookup = fake.sessionForPaymentIntent;
    fake.sessionForPaymentIntent = async () => sid;
    try {
      const { id } = await webhookObject("charge.updated", charge(paid.paymentId, 960));
      await settle();
      const failed = await (await db())
        .select()
        .from(org.providerEvents)
        .where(eq(org.providerEvents.eventId, id))
        .get();
      expect(failed).toMatchObject({ result: "error", processedAt: null });
      expect(await pollInterval(env.ctx, orgId)).toBe(15 * 60_000);
      fake.sessions.set(sid, saved);
      fake.events.set(id, {
        id,
        type: "charge.updated",
        kind: "charge",
        chargeId: "ch_960",
        paymentIntentId: paid.paymentId,
        balanceTxnId: "txn_960",
      });
      // Drop the stored session so only the event retry can find the payment.
      await (await env.ctx.orgs.mustOpen(orgId)).write((tx) =>
        tx.update(org.invoices).set({ paySessionId: null }).where(eq(org.invoices.id, inv.id)),
      );
      await pollPayments(env.ctx, orgId);
      const retried = await (await db())
        .select()
        .from(org.providerEvents)
        .where(eq(org.providerEvents.eventId, id))
        .get();
      expect(retried).toMatchObject({ result: "recorded" });
      expect((await providerPayments(inv.id))[0]).toMatchObject({ fee: 960 });
    } finally {
      fake.sessionForPaymentIntent = lookup;
    }

    // A charge that isn't from a Cosimo checkout, and one without its balance transaction yet.
    const other = await webhookObject("charge.updated", charge("pi_elsewhere", 1));
    const early = await webhookObject("charge.updated", {
      ...charge("pi_elsewhere", 2),
      balance_transaction: null,
    });
    expect(((await early.res.json()) as any).action).toBe("ignored");
    await settle();
    const rows = await (await db())
      .select()
      .from(org.providerEvents)
      .where(inArray(org.providerEvents.eventId, [other.id, early.id]))
      .all();
    expect(rows.map((r) => r.result)).toEqual(["ignored", "ignored"]);
  });
});

describe(`webhook endpoint events (${DB_MODE})`, () => {
  const setVersion = async (v: number) => {
    const h = await env.ctx.orgs.mustOpen(orgId);
    const s = (await h.db.select().from(org.orgSettings).get())!;
    const o = JSON.parse(s.paymentOptionsJson!);
    o.webhook_events_version = v;
    await h.write((tx) =>
      tx
        .update(org.orgSettings)
        .set({ paymentOptionsJson: JSON.stringify(o) })
        .where(eq(org.orgSettings.id, 1)),
    );
  };
  const version = async () =>
    JSON.parse((await (await db()).select().from(org.orgSettings).get())!.paymentOptionsJson!)
      .webhook_events_version;

  test("an endpoint registered by an older release gets the newer events from the job and from Save", async () => {
    const endpoint = fake.webhooks.at(-1)!.id;
    await setVersion(1);
    const n = fake.updatedWebhooks.length;
    await pollPayments(env.ctx, orgId);
    expect(fake.updatedWebhooks.length - n).toBe(1);
    expect(fake.updatedWebhooks.at(-1)).toMatchObject({ id: endpoint });
    expect(fake.updatedWebhooks.at(-1)!.events).toContain("charge.updated");
    expect(fake.updatedWebhooks.at(-1)!.events).toContain("charge.dispute.funds_reinstated");
    expect(await version()).toBe(WEBHOOK_EVENTS_VERSION);
    // Up to date: nothing more is sent.
    await pollPayments(env.ctx, orgId);
    expect(fake.updatedWebhooks.length - n).toBe(1);

    await setVersion(1);
    await setUpStripe();
    expect(fake.updatedWebhooks.length - n).toBe(2);
    expect(await version()).toBe(WEBHOOK_EVENTS_VERSION);
  });
});

// ----------------------------------------------------------------------------- refunds, disputes, payouts

async function paidInvoice(amount: number, fee: number) {
  const inv = await openInvoice(amount);
  const sid = await checkout(inv);
  const paid = fake.pay(sid, { gross: amount, fee, balanceTxnId: `txn_${sid}` });
  await webhook("checkout.session.completed", sid);
  await settle();
  const pp = (await providerPayments(inv.id))[0]!;
  return { inv, pi: paid.paymentId, paymentId: pp.paymentId };
}

async function adjustments(pi: string) {
  return (await db())
    .select()
    .from(org.providerAdjustments)
    .where(eq(org.providerAdjustments.providerPaymentId, pi))
    .orderBy(org.providerAdjustments.createdAt, org.providerAdjustments.amount)
    .all();
}

async function entry(id: string) {
  return (await owner.json("GET", `${base()}/entries/${id}`)).body;
}
const lineAmounts = (e: any) => e.lines.map((l: any) => [l.account_id, l.amount]);

async function reviewItemFor(entryId: string) {
  return (await (
    await db()
  )
    .select()
    .from(org.reviewItems)
    .where(eq(org.reviewItems.itemId, entryId))
    .get())!;
}

async function decide(entryId: string, action: "approve" | "reject") {
  const item = await reviewItemFor(entryId);
  const r = await owner.json("POST", `${base()}/review/${item.id}/${action}`, { note: null });
  expect(r.status).toBe(200);
}

async function stripeAccounts() {
  const s = (await (await db()).select().from(org.orgSettings).get())!;
  const o = JSON.parse(s.paymentOptionsJson!);
  return {
    clearing: s.paymentClearingAccountId!,
    fee: s.paymentFeeAccountId!,
    refund: o.refund_account_id as string,
    chargeback: o.chargeback_account_id as string,
  };
}

async function entriesFor(sourceType: string, paymentId: string) {
  return (await db())
    .select()
    .from(org.journalEntries)
    .where(and(eq(org.journalEntries.sourceType, sourceType), eq(org.journalEntries.sourceId, paymentId)))
    .all();
}

describe(`refunds and disputes (${DB_MODE})`, () => {
  let refunded: Awaited<ReturnType<typeof paidInvoice>>;

  test("saving the settings sets up Refunds and Allowances and a Chargebacks expense", async () => {
    const view = (await owner.json("GET", `${base()}/online-payments`)).body;
    // The template's 4050 is reused.
    expect(view.refund_account_id).toBe(acct["4050"]);
    const accounts = (await owner.json("GET", `${base()}/accounts`)).body.data;
    expect(accounts.find((a: any) => a.id === view.chargeback_account_id)).toMatchObject({
      name: "Chargebacks",
      type: "expense",
      is_active: true,
    });
  });

  test("a refund proposes one entry for review: Dr Refunds and Allowances, Cr clearing; the invoice stays paid", async () => {
    refunded = await paidInvoice(40_000, 1_190);
    const { inv, pi } = refunded;
    const acc = await stripeAccounts();
    fake.refunds.push({
      id: `re_${pi}_1`,
      paymentIntentId: pi,
      amount: 15_000,
      status: "succeeded",
      created: "2026-03-10",
    });
    const { res } = await webhook("charge.refunded", "ch_r1", { object: { payment_intent: pi } });
    expect(((await res.json()) as any).action).toBe("refund");
    await settle();
    const adj = await adjustments(pi);
    expect(adj).toHaveLength(1);
    expect(adj[0]).toMatchObject({
      kind: "refund",
      amount: 15_000,
      fee: 0,
      invoiceId: inv.id,
      paymentId: refunded.paymentId,
      occurredOn: "2026-03-10",
    });
    const e = await entry(adj[0]!.entryId!);
    expect(e).toMatchObject({
      status: "pending_review",
      source_type: "payment_refund",
      source_id: refunded.paymentId,
      date: "2026-03-10",
      memo: `Stripe refund, invoice ${inv.number}`,
      created_by_actor: "integration",
    });
    expect(lineAmounts(e)).toEqual([
      [acc.refund, 15_000],
      [acc.clearing, -15_000],
    ]);
    const item = await reviewItemFor(e.id);
    expect(item.reason).toBe("Refunds are issued in Stripe; confirm the entry.");
    expect(JSON.parse(item.payloadJson!).provider_adjustment).toMatchObject({
      kind: "refund",
      amount: 15_000,
      invoice_number: inv.number,
      payment_id: pi,
    });
    expect(await getInvoice(inv.id)).toMatchObject({
      status: "paid",
      online_refunded: 0,
      refund_pending_review: true,
      refund_rejected: false,
    });
  });

  test("a second partial refund through a redelivery, another event, and polling together proposes once", async () => {
    const { pi, paymentId } = refunded;
    fake.refunds.push({
      id: `re_${pi}_2`,
      paymentIntentId: pi,
      amount: 5_000,
      status: "succeeded",
      created: "2026-03-11",
    });
    // A bank refund still pending proposes nothing yet.
    fake.refunds.push({
      id: `re_${pi}_3`,
      paymentIntentId: pi,
      amount: 1_000,
      status: "pending",
      created: "2026-03-11",
    });
    const object = { payment_intent: pi };
    const first = await webhook("charge.refunded", "ch_r1", { object });
    await Promise.all([
      webhook("charge.refunded", "ch_r1", { id: first.id, object }),
      webhook("charge.refunded", "ch_r1", { object }),
      pollPayments(env.ctx, orgId),
      syncRefunds(env.ctx, orgId),
      syncRefunds(env.ctx, orgId, { paymentIntentId: pi }),
    ]);
    await settle();
    const adj = await adjustments(pi);
    expect(adj.map((a) => a.amount).sort()).toEqual([15_000, 5_000].sort());
    expect(await entriesFor("payment_refund", paymentId)).toHaveLength(2);
  });

  test("approving posts the refund; a rejected refund isn't proposed again", async () => {
    const { inv, pi, paymentId } = refunded;
    const acc = await stripeAccounts();
    const clearingBefore = await postedBalance(acc.clearing);
    const adj = await adjustments(pi);
    const big = adj.find((a) => a.amount === 15_000)!;
    const small = adj.find((a) => a.amount === 5_000)!;
    await decide(big.entryId!, "approve");
    expect((await entry(big.entryId!)).status).toBe("posted");
    expect((await postedBalance(acc.clearing)) - clearingBefore).toBe(-15_000);
    expect(await getInvoice(inv.id)).toMatchObject({
      status: "paid",
      online_refunded: 15_000,
      refund_pending_review: true,
    });

    await decide(small.entryId!, "reject");
    await webhook("charge.refunded", "ch_r1", { object: { payment_intent: pi } });
    await pollPayments(env.ctx, orgId);
    await settle();
    expect(await adjustments(pi)).toHaveLength(2);
    expect(await entriesFor("payment_refund", paymentId)).toHaveLength(2);
    expect(await getInvoice(inv.id)).toMatchObject({
      online_refunded: 15_000,
      refund_pending_review: false,
      refund_rejected: true,
    });
  });

  test("a dispute proposes Dr Chargebacks and the dispute fee, Cr clearing; funds reinstated propose the reversal", async () => {
    const { inv, pi, paymentId } = await paidInvoice(30_000, 900);
    const acc = await stripeAccounts();
    const withdrawal: DisputeMovement = {
      balanceTxnId: `txn_dw_${pi}`,
      disputeId: `dp_${pi}`,
      paymentIntentId: pi,
      kind: "withdrawal",
      amount: 30_000,
      fee: 1_500,
      created: "2026-03-12",
    };
    fake.disputes.set(`dp_${pi}`, [withdrawal]);
    await webhook("charge.dispute.created", `dp_${pi}`);
    await webhook("charge.dispute.funds_withdrawn", `dp_${pi}`);
    await settle();
    let adj = await adjustments(pi);
    expect(adj).toHaveLength(1);
    expect(adj[0]).toMatchObject({ kind: "dispute_withdrawal", amount: 30_000, fee: 1_500 });
    const w = await entry(adj[0]!.entryId!);
    expect(w).toMatchObject({
      status: "pending_review",
      source_type: "payment_dispute",
      source_id: paymentId,
      date: "2026-03-12",
      memo: `Stripe dispute, invoice ${inv.number}`,
    });
    expect(lineAmounts(w)).toEqual([
      [acc.chargeback, 30_000],
      [acc.fee, 1_500],
      [acc.clearing, -31_500],
    ]);
    expect((await reviewItemFor(w.id)).reason).toBe("Disputes are decided in Stripe; confirm the entry.");

    // Won: Stripe returns the funds (and, here, the fee).
    fake.disputes.set(`dp_${pi}`, [
      withdrawal,
      {
        ...withdrawal,
        balanceTxnId: `txn_dr_${pi}`,
        kind: "reinstatement",
        fee: -1_500,
        created: "2026-04-20",
      },
    ]);
    await webhook("charge.dispute.funds_reinstated", `dp_${pi}`);
    await webhook("charge.dispute.closed", `dp_${pi}`);
    await pollPayments(env.ctx, orgId);
    await settle();
    adj = await adjustments(pi);
    expect(adj.map((a) => a.kind).sort()).toEqual(["dispute_reinstatement", "dispute_withdrawal"]);
    const r = await entry(adj.find((a) => a.kind === "dispute_reinstatement")!.entryId!);
    expect(r.memo).toBe(`Stripe dispute funds returned, invoice ${inv.number}`);
    expect(lineAmounts(r)).toEqual([
      [acc.clearing, 31_500],
      [acc.fee, -1_500],
      [acc.chargeback, -30_000],
    ]);
    expect(await entriesFor("payment_dispute", paymentId)).toHaveLength(2);

    await decide(w.id, "approve");
    expect((await getInvoice(inv.id)).online_disputed).toBe(30_000);
    await decide(r.id, "approve");
    expect(await getInvoice(inv.id)).toMatchObject({ online_disputed: 0, refund_pending_review: false });
  });

  test("without Refunds: Read a refund event is set aside, not retried, and polling skips refunds without failing", async () => {
    const { pi } = await paidInvoice(7_000, 233);
    fake.refunds.push({
      id: `re_${pi}`,
      paymentIntentId: pi,
      amount: 2_000,
      status: "succeeded",
      created: "2026-03-13",
    });
    fake.refundsDenied = true;
    try {
      const { id } = await webhook("charge.refunded", "ch_denied", { object: { payment_intent: pi } });
      await settle();
      const row = await (await db())
        .select()
        .from(org.providerEvents)
        .where(eq(org.providerEvents.eventId, id))
        .get();
      expect(row).toMatchObject({ result: "ignored" });
      expect(row!.processedAt).not.toBeNull();
      expect(row!.error).toContain("permissions");
      const out = await pollPayments(env.ctx, orgId);
      expect(out.refunds).toBe(0);
      expect(out.failed).toBe(0);
      expect(await adjustments(pi)).toHaveLength(0);
    } finally {
      fake.refundsDenied = false;
    }
    // With the permission back, the next check proposes it.
    expect((await pollPayments(env.ctx, orgId)).refunds).toBe(1);
    expect(await adjustments(pi)).toHaveLength(1);
  });

  test("an org set up before refunds were handled gets the accounts on its first refund", async () => {
    const before = await stripeAccounts();
    const h = await env.ctx.orgs.mustOpen(orgId);
    const s0 = (await h.db.select().from(org.orgSettings).get())!;
    const o = JSON.parse(s0.paymentOptionsJson!);
    delete o.refund_account_id;
    delete o.chargeback_account_id;
    await h.write((tx) =>
      tx
        .update(org.orgSettings)
        .set({ paymentOptionsJson: JSON.stringify(o) })
        .where(eq(org.orgSettings.id, 1)),
    );
    expect((await owner.json("GET", `${base()}/online-payments`)).body.refund_account_id).toBeNull();
    const { pi } = await paidInvoice(8_000, 262);
    fake.refunds.push({
      id: `re_${pi}`,
      paymentIntentId: pi,
      amount: 8_000,
      status: "succeeded",
      created: "2026-03-13",
    });
    await syncRefunds(env.ctx, orgId, { paymentIntentId: pi });
    const e = await entry((await adjustments(pi))[0]!.entryId!);
    // Found again, not duplicated.
    expect(await stripeAccounts()).toEqual(before);
    expect(lineAmounts(e)[0]).toEqual([before.refund, 8_000]);
  });

  test("refund, dispute, and payout events stored before they were handled are processed once, if Stripe still has them", async () => {
    const { pi } = await paidInvoice(12_000, 378);
    fake.refunds.push({
      id: `re_${pi}_old`,
      paymentIntentId: pi,
      amount: 12_000,
      status: "succeeded",
      created: "2026-03-14",
    });
    const h = await env.ctx.orgs.mustOpen(orgId);
    const at = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    await h.write((tx) =>
      tx.insert(org.providerEvents).values([
        {
          id: "row_recent",
          provider: "stripe",
          eventId: "evt_unhandled_recent",
          type: "charge.refunded",
          receivedAt: at(3),
          processedAt: at(3),
          result: "unhandled",
        },
        {
          id: "row_old",
          provider: "stripe",
          eventId: "evt_unhandled_old",
          type: "charge.refunded",
          receivedAt: at(40),
          processedAt: at(40),
          result: "unhandled",
        },
      ]),
    );
    fake.events.set("evt_unhandled_recent", {
      id: "evt_unhandled_recent",
      type: "charge.refunded",
      kind: "refund",
      paymentIntentId: pi,
    });
    await pollPayments(env.ctx, orgId);
    const rows = await (await db())
      .select()
      .from(org.providerEvents)
      .where(inArray(org.providerEvents.id, ["row_recent", "row_old"]))
      .orderBy(org.providerEvents.id)
      .all();
    expect(rows.map((r) => [r.id, r.result])).toEqual([
      ["row_old", "unhandled"],
      ["row_recent", "recorded"],
    ]);
    const processedAt = rows[1]!.processedAt;
    expect(await adjustments(pi)).toHaveLength(1);
    // Once: a second run leaves it alone.
    await pollPayments(env.ctx, orgId);
    const again = await (await db())
      .select()
      .from(org.providerEvents)
      .where(eq(org.providerEvents.id, "row_recent"))
      .get();
    expect(again!.processedAt).toBe(processedAt!);
    expect(await adjustments(pi)).toHaveLength(1);
    expect(await staleUnhandledEvents(await db())).toBe(1);
  });
});

describe(`payouts on Categorize (${DB_MODE})`, () => {
  let bankId: string;

  const importCsv = async (rows: string[]) => {
    const r = await owner.json("POST", `${base()}/bank-accounts/${bankId}/import`, {
      filename: `stripe-${rows.length}-${Date.now()}.csv`,
      content: `Date,Description,Amount\n${rows.join("\n")}\n`,
    });
    expect(r.status).toBe(200);
  };
  const txns = async () =>
    (await owner.json("GET", `${base()}/bank-transactions?bank_account_id=${bankId}`)).body.data as any[];
  const byDescription = async (d: string) => (await txns()).find((t) => t.description === d);
  const payoutRow = async (id: string) =>
    (await db()).select().from(org.providerPayouts).where(eq(org.providerPayouts.payoutId, id)).get();

  beforeAll(async () => {
    bankId = (
      await owner.json("POST", `${base()}/bank-accounts`, {
        name: "Operating",
        kind: "checking",
        ledger_account_id: acct["1000"],
      })
    ).body.id;
  });

  test("a payout before the import is suggested on the matching deposit; accepting it links the payout and nets clearing to zero", async () => {
    const acc = await stripeAccounts();
    const clearingBefore = await postedBalance(acc.clearing);
    await paidInvoice(50_000, 1_480);
    expect((await postedBalance(acc.clearing)) - clearingBefore).toBe(48_520);

    fake.payouts.set("po_before", {
      id: "po_before",
      amount: 48_520,
      arrivalDate: "2026-03-20",
      status: "paid",
    });
    const { res } = await webhook("payout.paid", "po_before");
    expect(((await res.json()) as any).action).toBe("payout");
    await settle();
    expect(await payoutRow("po_before")).toMatchObject({ amount: 48_520, status: "paid", bankTxnId: null });

    await importCsv([
      "03/21/2026,STRIPE TRANSFER A,485.20",
      "03/21/2026,STRIPE TRANSFER CENT OFF,485.21",
      "03/28/2026,STRIPE TRANSFER LATE,485.20",
    ]);
    const hit = await byDescription("STRIPE TRANSFER A");
    expect(hit.suggestion).toMatchObject({
      source: "payout",
      transfer_account_id: acc.clearing,
      memo: "Stripe payout 2026-03-20",
      payout_id: "po_before",
      payout_arrival_date: "2026-03-20",
    });
    // A different amount, or outside the window: nothing.
    expect((await byDescription("STRIPE TRANSFER CENT OFF")).suggestion).toBeNull();
    expect((await byDescription("STRIPE TRANSFER LATE")).suggestion).toBeNull();

    const r = await owner.json("POST", `${base()}/bank-transactions/${hit.id}/transfer`, {
      account_id: acc.clearing,
      memo: hit.suggestion.memo,
    });
    expect(r.status).toBe(200);
    const linked = await payoutRow("po_before");
    expect(linked).toMatchObject({ bankTxnId: hit.id });
    expect((await entry(linked!.entryId!)).status).toBe("posted");
    // Payment in, fee out, payout out: nothing left in clearing.
    expect((await postedBalance(acc.clearing)) - clearingBefore).toBe(0);

    // Undo sends the deposit back and frees the payout to match again.
    expect((await owner.json("POST", `${base()}/bank-transactions/${hit.id}/undo`, {})).status).toBe(200);
    expect(await payoutRow("po_before")).toMatchObject({ bankTxnId: null, entryId: null });
  });

  test("a payout that arrives after the import is suggested on the existing deposit", async () => {
    await importCsv(["03/25/2026,STRIPE PAYOUT LATER,300.00", "03/25/2026,SOMETHING ELSE,300.01"]);
    expect((await byDescription("STRIPE PAYOUT LATER")).suggestion).toBeNull();
    fake.payouts.set("po_after", {
      id: "po_after",
      amount: 30_000,
      arrivalDate: "2026-03-24",
      status: "paid",
    });
    await pollPayments(env.ctx, orgId);
    const t = await byDescription("STRIPE PAYOUT LATER");
    expect(t.suggestion).toMatchObject({ source: "payout", payout_id: "po_after" });
    expect((await byDescription("SOMETHING ELSE")).suggestion).toBeNull();
    // Polling again changes nothing.
    await pollPayments(env.ctx, orgId);
    expect((await byDescription("STRIPE PAYOUT LATER")).suggestion.payout_id).toBe("po_after");
    const pending = (await txns()).filter((x) => x.suggestion?.payout_id === "po_after");
    expect(pending).toHaveLength(1);
  });
});

describe(`cash balances and the admin status (${DB_MODE})`, () => {
  test("refresh stores balances, at most every 6 hours and 200 customers a run; the invoice route and admin status show them", async () => {
    await setUpStripe({ methods: ["card", "us_bank_account", "customer_balance"] });
    const inv = await openInvoice(9_000);
    await checkout(inv);
    // An earlier test replaced this customer's Stripe ID; use the stored one.
    const cus = (await (
      await db()
    )
      .select()
      .from(org.providerCustomers)
      .where(eq(org.providerCustomers.contactId, customer))
      .get())!.providerCustomerId;
    fake.cashBalances.set(cus, 12_500);
    const n0 = fake.cashBalanceCalls.length;
    expect(await refreshCashBalances(env.ctx, orgId)).toBeGreaterThanOrEqual(1);
    const stored = await (await db())
      .select()
      .from(org.providerCustomers)
      .where(eq(org.providerCustomers.contactId, customer))
      .get();
    expect(stored).toMatchObject({ cashBalance: 12_500 });
    expect(stored!.cashBalanceCheckedAt).not.toBeNull();
    // Within 6 hours: no calls.
    const n1 = fake.cashBalanceCalls.length;
    expect(await refreshCashBalances(env.ctx, orgId)).toBe(0);
    expect(fake.cashBalanceCalls.length).toBe(n1);
    expect(n1 - n0).toBeGreaterThanOrEqual(1);

    // The invoice route returns the stored balance while it is fresh; bookkeepers can read it.
    const path = `${base()}/invoices/${inv.id}/online-pay/cash-balance`;
    const r = await keeper.json("GET", path);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ amount: 12_500, currency: "USD", error: null });
    expect(fake.cashBalanceCalls.length).toBe(n1);

    const admin = await login(env, "pay-admin@example.com", { admin: true });
    const status = (await admin.json("GET", "/api/v1/admin/status")).body;
    const mine = status.online_payments.find((o: any) => o.org_id === orgId);
    expect(mine).toMatchObject({
      org_name: "Pay Co",
      livemode: false,
      webhook_mode: "registered",
      cash_balances: [{ contact_name: "Globex", amount: 12_500 }],
    });
    expect(mine.unmatched_payouts).toBeGreaterThanOrEqual(1);
    expect(mine.pending_reviews).toBeGreaterThanOrEqual(0);

    // Stale: read live.
    const h = await env.ctx.orgs.mustOpen(orgId);
    const old = new Date(Date.now() - 10 * 60_000).toISOString();
    await h.write((tx) =>
      tx
        .update(org.providerCustomers)
        .set({ cashBalanceCheckedAt: old })
        .where(eq(org.providerCustomers.contactId, customer)),
    );
    fake.cashBalances.set(cus, 0);
    expect((await owner.json("GET", path)).body.amount).toBe(0);
    expect(fake.cashBalanceCalls.at(-1)).toBe(cus);

    // The cap: 250 customers, one run reads 200.
    await h.write(async (tx) => {
      for (let i = 0; i < 250; i++) {
        const id = `cap-contact-${i}`;
        await tx.insert(org.contacts).values({ id, kind: "customer", name: `Cap ${i}` });
        await tx
          .insert(org.providerCustomers)
          .values({ contactId: id, provider: "stripe", providerCustomerId: `cus_cap_${i}` });
      }
    });
    const n2 = fake.cashBalanceCalls.length;
    expect(await refreshCashBalances(env.ctx, orgId, { force: true })).toBe(200);
    expect(fake.cashBalanceCalls.length - n2).toBe(200);
    // Never-checked customers go first.
    expect(fake.cashBalanceCalls.slice(n2).every((c) => c.startsWith("cus_cap_"))).toBe(true);
    await setUpStripe();
  });
});
