/**
 * Link existing website plans (`plans` collection) to one Stripe product each,
 * using the same code the admin uses when a plan is created or edited
 * (PlanModule/services/planStripeSync.service.ts).
 *
 * - Creates product `skyborne_plan_<planId>` plus monthly/yearly USD catalogue prices.
 * - Safe to run more than once: existing products/prices are reused, never duplicated.
 * - Does NOT touch existing subscriptions, customers or the old duplicate products.
 * - Until a plan is linked, checkout keeps working exactly as before.
 *
 * Dry run (default, reads Stripe + Mongo only):
 *   npx ts-node --transpile-only src/scripts/linkPlansToStripe.ts
 * Apply:
 *   $env:APPLY="1"; npx ts-node --transpile-only src/scripts/linkPlansToStripe.ts
 * Options:
 *   $env:PLANS="Gold Package,Diamond Package"   only these plan names
 *   $env:INCLUDE_INACTIVE="1"                   also link inactive plans
 */
import dns from "dns";
import path from "path";
import dotenv from "dotenv";
import mongoose from "mongoose";

dns.setServers(["8.8.8.8", "1.1.1.1"]);
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

import PlanModel from "../modules/PlanModule/models/Plan";
import { syncPlanToStripe } from "../modules/PlanModule/services/planStripeSync.service";

const APPLY = process.env.APPLY === "1";
const INCLUDE_INACTIVE = process.env.INCLUDE_INACTIVE === "1";
const ONLY = String(process.env.PLANS || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

(async () => {
  await mongoose.connect(String(process.env.MONGO_URI));
  const key = String(process.env.STRIPE_SECRET_KEY || "");
  console.log(APPLY ? "== APPLY ==" : "== DRY RUN (set APPLY=1 to write) ==");
  console.log("Stripe mode:", key.startsWith("sk_live") ? "LIVE" : key.startsWith("sk_test") ? "TEST" : "unknown");

  const plans = await PlanModel.find(INCLUDE_INACTIVE ? {} : { isActive: true })
    .sort({ order: 1 })
    .lean();

  for (const plan of plans) {
    if (ONLY.length && !ONLY.includes(String(plan.name).toLowerCase())) continue;

    try {
      const result = await syncPlanToStripe(plan as any, { dryRun: !APPLY });
      const label = `${plan.name} ($${plan.price}/month, ${plan.isActive ? "active" : "inactive"})`;
      if (result.actions.length === 0) {
        console.log(`OK    ${label}: already linked to ${result.productId}`);
      } else {
        console.log(`${APPLY ? "DONE " : "WOULD"} ${label}:`);
        result.actions.forEach((a) => console.log(`        - ${a}`));
      }
    } catch (e: any) {
      console.log(`FAIL  ${plan.name}: ${e?.message || e}`);
    }
  }

  if (APPLY) {
    console.log("\nNow:");
    const after = await PlanModel.find({}).sort({ order: 1 }).lean();
    for (const p of after) {
      console.log(" ", p.name, "->", (p as any).stripeProductId || "(not linked)", JSON.stringify((p as any).stripePriceIds || {}));
    }
  }

  await mongoose.disconnect();
})().catch(async (e) => {
  console.error(e);
  await mongoose.disconnect();
  process.exit(1);
});
