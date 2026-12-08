/**
 * Update the feature text shown on the website's plan cards (home page
 * "Find Your Wellness Plan") to match the plan change of 23 Nov 2026:
 * Zumba now runs as Yoga, so Diamond = 4 Yoga and Platinum = 4 Yoga + 1 Specialized.
 *
 * Changes ONLY the `features` array of these plans. Prices, Stripe IDs,
 * services and class counts are not touched.
 *
 * Dry run (default):  npx ts-node --transpile-only src/scripts/updatePlanFeatureText.ts
 * Apply:              $env:APPLY="1"; npx ts-node --transpile-only src/scripts/updatePlanFeatureText.ts
 *
 * A backup of the old feature text is written to the current folder before any change.
 */
import dns from "dns";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import mongoose from "mongoose";

dns.setServers(["8.8.8.8", "1.1.1.1"]);
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

const APPLY = process.env.APPLY === "1";

// name -> { expected old features, new features }
const CHANGES: Record<string, { from: string[]; to: string[] }> = {
  "Gold Package": {
    from: ["Includes 2 classes per month"],
    to: ["2 Yoga Classes per month"],
  },
  "Diamond Package": {
    from: ["2 Yoga Classes", "2 Zumba Classes"],
    to: ["4 Yoga Classes per month"],
  },
  "Platinum Package": {
    from: ["2 Yoga Classes", "2 Zumba Classes", "1 Specialized Class"],
    to: ["4 Yoga Classes per month", "1 Specialized Class per month"],
  },
};

const same = (a: unknown, b: string[]) =>
  Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);

(async () => {
  await mongoose.connect(String(process.env.MONGO_URI));
  const plans = mongoose.connection.db!.collection("plans");

  console.log(APPLY ? "== APPLY ==" : "== DRY RUN (set APPLY=1 to write) ==");

  const docs = await plans.find({ name: { $in: Object.keys(CHANGES) } }).toArray();
  const backup = docs.map((d) => ({ _id: String(d._id), name: d.name, features: d.features }));
  if (APPLY) {
    const file = `plan-features-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    fs.writeFileSync(file, JSON.stringify(backup, null, 2));
    console.log("Backup written:", file);
  }

  for (const [name, change] of Object.entries(CHANGES)) {
    const doc = docs.find((d) => d.name === name);
    if (!doc) {
      console.log(`SKIP  ${name}: not found`);
      continue;
    }
    if (same(doc.features, change.to)) {
      console.log(`OK    ${name}: already updated`);
      continue;
    }
    if (!same(doc.features, change.from)) {
      console.log(`SKIP  ${name}: features are not what was expected, left alone:`, doc.features);
      continue;
    }
    console.log(`${APPLY ? "WRITE" : "WOULD"} ${name}:`, doc.features, "->", change.to);
    if (APPLY) {
      const res = await plans.updateOne(
        { _id: doc._id, features: change.from },
        { $set: { features: change.to, updatedAt: new Date() } },
      );
      console.log(`      matched ${res.matchedCount}, modified ${res.modifiedCount}`);
    }
  }

  const after = await plans.find({ name: { $in: Object.keys(CHANGES) } }).toArray();
  console.log("\nNow:");
  for (const d of after) console.log(" ", d.name, JSON.stringify(d.features));

  await mongoose.disconnect();
})().catch(async (e) => {
  console.error(e);
  await mongoose.disconnect();
  process.exit(1);
});
