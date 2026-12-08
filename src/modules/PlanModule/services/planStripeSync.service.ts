/**
 * Keeps each website plan (`plans` collection) mapped to exactly one Stripe product.
 *
 * Duplicate protection:
 *  - The Stripe product id is derived from the plan's Mongo _id
 *    (`skyborne_plan_<_id>`). Stripe refuses to create a second product with the
 *    same id, so retries, double clicks or parallel requests cannot create duplicates.
 *  - Catalogue prices use fixed lookup keys (`skyborne_plan_<_id>_monthly|yearly`).
 *    An existing price with the same amount is reused. When the amount changes a new
 *    price takes over the lookup key and the old one is archived (existing
 *    subscriptions are not affected by archiving a price).
 *
 * Checkout keeps its current pricing (USD or converted local currency), but now
 * attaches the charge to this product instead of creating a new product each time.
 */
import Stripe from "stripe";
import PlanModel from "../models/Plan";

let stripeClient: Stripe | null = null;
const getStripe = (): Stripe => {
  if (!process.env.STRIPE_SECRET_KEY) {
    throw new Error("STRIPE_SECRET_KEY is not defined");
  }
  if (!stripeClient) {
    stripeClient = new Stripe(process.env.STRIPE_SECRET_KEY);
  }
  return stripeClient;
};

/** Set STRIPE_PLAN_SYNC=off to stop the admin from writing to Stripe. */
export const isPlanStripeSyncEnabled = (): boolean =>
  String(process.env.STRIPE_PLAN_SYNC || "on").trim().toLowerCase() !== "off";

export const stripeProductIdForPlan = (planId: string): string =>
  `skyborne_plan_${planId}`;

const lookupKeyForPlan = (planId: string, interval: "month" | "year"): string =>
  `skyborne_plan_${planId}_${interval === "year" ? "yearly" : "monthly"}`;

const toCents = (usd: number): number => Math.round(Number(usd || 0) * 100);

const isStripeError = (err: unknown, code: string): boolean =>
  typeof err === "object" && err !== null && (err as { code?: string }).code === code;

type PlanLike = {
  _id: unknown;
  uuid?: string;
  name: string;
  description?: string;
  price?: number;
  isActive?: boolean;
};

export interface PlanStripeSyncResult {
  productId: string;
  monthlyPriceId: string;
  yearlyPriceId: string;
  actions: string[];
}

async function ensureProduct(plan: PlanLike, dryRun: boolean, actions: string[]) {
  const stripe = getStripe();
  const planId = String(plan._id);
  const productId = stripeProductIdForPlan(planId);
  const name = plan.name.trim();
  const description = String(plan.description || "").trim();

  let product: Stripe.Product | null = null;
  try {
    product = await stripe.products.retrieve(productId);
  } catch (err) {
    if (!isStripeError(err, "resource_missing")) throw err;
  }

  if (!product || (product as unknown as { deleted?: boolean }).deleted) {
    actions.push(`create product ${productId} "${name}"`);
    if (dryRun) return productId;
    try {
      await stripe.products.create({
        id: productId,
        name,
        ...(description ? { description } : {}),
        metadata: { planId, planUuid: String(plan.uuid || ""), source: "skyborne-plan" },
      });
    } catch (err) {
      // Created by a parallel request in the meantime: fine, it is the same product.
      if (!isStripeError(err, "resource_already_exists")) throw err;
    }
    return productId;
  }

  const needsUpdate =
    product.name !== name ||
    String(product.description || "") !== description ||
    product.active !== true;
  if (needsUpdate) {
    actions.push(`update product ${productId} name/description`);
    if (!dryRun) {
      await stripe.products.update(productId, {
        name,
        description: description || "",
        // Keep the product active so checkout and renewals can always use it.
        active: true,
      });
    }
  }
  return productId;
}

async function ensurePrice(
  planId: string,
  productId: string,
  interval: "month" | "year",
  usdAmount: number,
  dryRun: boolean,
  actions: string[],
): Promise<string> {
  const stripe = getStripe();
  const lookupKey = lookupKeyForPlan(planId, interval);
  const unitAmount = toCents(usdAmount);

  const existing = (
    await stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 1 })
  ).data[0];

  if (
    existing &&
    existing.unit_amount === unitAmount &&
    existing.currency === "usd" &&
    existing.recurring?.interval === interval &&
    (typeof existing.product === "string" ? existing.product : existing.product?.id) === productId
  ) {
    return existing.id;
  }

  actions.push(
    `${existing ? "replace" : "create"} ${interval}ly price ${lookupKey}: USD ${(unitAmount / 100).toFixed(2)}` +
      (existing ? ` (was ${((existing.unit_amount || 0) / 100).toFixed(2)}, old price archived)` : ""),
  );
  if (dryRun) return existing?.id || `(new ${interval}ly price)`;

  const created = await stripe.prices.create({
    product: productId,
    currency: "usd",
    unit_amount: unitAmount,
    recurring: { interval, interval_count: 1 },
    lookup_key: lookupKey,
    transfer_lookup_key: true,
    metadata: { planId, source: "skyborne-plan" },
  });

  if (existing) {
    await stripe.prices.update(existing.id, { active: false });
  }
  return created.id;
}

/**
 * Create or update the Stripe product + catalogue prices for a plan.
 * With dryRun, nothing is written (to Stripe or Mongo); `actions` lists what would happen.
 */
export async function syncPlanToStripe(
  plan: PlanLike,
  options: { dryRun?: boolean } = {},
): Promise<PlanStripeSyncResult> {
  const dryRun = Boolean(options.dryRun);
  const actions: string[] = [];
  const planId = String(plan._id);
  const monthlyUsd = Number(plan.price || 0);
  const yearlyUsd = Number((monthlyUsd * 12).toFixed(2)); // same rule as resolvePlanPrice

  const productId = await ensureProduct(plan, dryRun, actions);
  const monthlyPriceId = await ensurePrice(planId, productId, "month", monthlyUsd, dryRun, actions);
  const yearlyPriceId = await ensurePrice(planId, productId, "year", yearlyUsd, dryRun, actions);

  if (!dryRun) {
    const stripe = getStripe();
    const product = await stripe.products.retrieve(productId);
    const currentDefault =
      typeof product.default_price === "string"
        ? product.default_price
        : product.default_price?.id;
    if (currentDefault !== monthlyPriceId) {
      await stripe.products.update(productId, { default_price: monthlyPriceId });
    }

    await PlanModel.updateOne(
      { _id: plan._id },
      {
        $set: {
          stripeProductId: productId,
          stripePriceIds: { monthly: monthlyPriceId, yearly: yearlyPriceId },
          stripeSyncedAt: new Date(),
          stripeSyncError: "",
        },
      },
    );
  }

  return { productId, monthlyPriceId, yearlyPriceId, actions };
}

/**
 * Used by the admin endpoints: never throws, so a Stripe outage cannot block
 * saving a plan. The error is stored on the plan and shown in the admin.
 */
export async function trySyncPlanToStripe(
  plan: PlanLike | null | undefined,
): Promise<{ ok: boolean; skipped?: boolean; error?: string; productId?: string }> {
  if (!plan) return { ok: false, error: "Plan not found" };
  if (!isPlanStripeSyncEnabled()) return { ok: true, skipped: true };

  try {
    const result = await syncPlanToStripe(plan);
    return { ok: true, productId: result.productId };
  } catch (err: any) {
    const message = String(err?.message || err || "Stripe sync failed");
    console.error(`❌ Stripe sync failed for plan ${String(plan._id)}:`, message);
    await PlanModel.updateOne({ _id: plan._id }, { $set: { stripeSyncError: message } }).catch(
      () => undefined,
    );
    return { ok: false, error: message };
  }
}
