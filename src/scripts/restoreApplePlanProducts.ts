/**
 * Restore the Apple in-app purchase products in production.
 *
 * Why: on 24 Nov 2026 "Migrate Legacy Plans" created 4 plan products in
 * production with no Apple product IDs. GET /payment/apple-iap/products only
 * uses its built-in list when there are NO plan products, so it now returns an
 * empty list and the iPhone app has nothing to sell.
 *
 * What: copies the 3 Apple products the iPhone app sells (planKey gold-yoga,
 * diamond, platinum, with com.skyborne.<plan>.monthly / .yearly) from the
 * `test` database, which matches the client's Plan Management screenshot.
 * Rows that already exist in production are left alone. Nothing is deleted.
 *
 * Dry run (default):  npx ts-node --transpile-only src/scripts/restoreApplePlanProducts.ts
 * Apply:              $env:APPLY="1"; npx ts-node --transpile-only src/scripts/restoreApplePlanProducts.ts
 */
import dns from "dns";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import mongoose from "mongoose";

dns.setServers(["8.8.8.8", "1.1.1.1"]);
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

const APPLY = process.env.APPLY === "1";
const SOURCE_DB = "test";
const TARGET_DB = "skyborne-production";
const KEYS = ["gold-yoga", "diamond", "platinum"];
const EXPECTED_IDS: Record<string, string[]> = {
  "gold-yoga": ["com.skyborne.gold.monthly", "com.skyborne.gold.yearly"],
  diamond: ["com.skyborne.diamond.monthly", "com.skyborne.diamond.yearly"],
  platinum: ["com.skyborne.platinum.monthly", "com.skyborne.platinum.yearly"],
};

(async () => {
  await mongoose.connect(String(process.env.MONGO_URI));
  const client = mongoose.connection.getClient();
  const source = client.db(SOURCE_DB).collection("planproducts");
  const target = client.db(TARGET_DB).collection("planproducts");

  console.log(APPLY ? "== APPLY ==" : "== DRY RUN (set APPLY=1 to write) ==");

  const before = await target.find().toArray();
  if (APPLY) {
    const file = `planproducts-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    fs.writeFileSync(file, JSON.stringify(before, null, 2));
    console.log("Backup of production plan products:", file);
  }

  for (const key of KEYS) {
    const src = await source.findOne({ planKey: key });
    if (!src) {
      console.log(`SKIP  ${key}: not in ${SOURCE_DB}`);
      continue;
    }
    const ids = [...(src.appleProductIds || [])].sort();
    if (JSON.stringify(ids) !== JSON.stringify([...EXPECTED_IDS[key]].sort())) {
      console.log(`SKIP  ${key}: Apple IDs in ${SOURCE_DB} are not the expected ones:`, src.appleProductIds);
      continue;
    }
    const existing = await target.findOne({ planKey: key });
    if (existing) {
      console.log(`OK    ${key}: already in production (Apple IDs: ${JSON.stringify(existing.appleProductIds)}), left alone`);
      continue;
    }
    const doc = {
      planKey: src.planKey,
      displayName: src.displayName,
      description: src.description || "",
      price: src.price,
      currency: src.currency || "USD",
      billingType: src.billingType || "monthly",
      appleProductIds: src.appleProductIds,
      googleProductIds: src.googleProductIds || [],
      stripePriceIds: src.stripePriceIds || [],
      isActive: src.isActive !== false,
      createdAt: new Date(),
      updatedAt: new Date(),
      __v: 0,
    };
    console.log(`${APPLY ? "ADD  " : "WOULD ADD"} ${key}: ${doc.displayName} $${doc.price}`, doc.appleProductIds);
    if (APPLY) await target.insertOne(doc);
  }

  const after = await target.find().toArray();
  console.log("\nProduction plan products now:");
  for (const d of after) console.log(" ", d.planKey, "|", d.displayName, "| Apple:", JSON.stringify(d.appleProductIds));
  const sellable = after.filter((d) => d.isActive !== false).flatMap((d) => d.appleProductIds || []);
  console.log(`\nApple products the iPhone app will be offered: ${sellable.length}`, sellable);

  await mongoose.disconnect();
})().catch(async (e) => {
  console.error(e);
  await mongoose.disconnect();
  process.exit(1);
});
