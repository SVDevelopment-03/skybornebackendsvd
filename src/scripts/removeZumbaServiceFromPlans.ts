/**
 * Remove the leftover "Zumba Dance" service from website plans.
 *
 * Since the plan change of 23 Nov 2026 every plan has "Zumba Dance" with
 * 0 classes/month. It still shows up in plan data (signup/upgrade screens,
 * mobile app) and blocks editing a plan in the admin when the Zumba service
 * no longer exists.
 *
 * Only removes a Zumba entry when its class count is 0, so member credits
 * and classCountPerMonth do not change. Prices, features and Stripe are not touched.
 *
 * Dry run (default):  npx ts-node --transpile-only src/scripts/removeZumbaServiceFromPlans.ts
 * Apply:              $env:APPLY="1"; npx ts-node --transpile-only src/scripts/removeZumbaServiceFromPlans.ts
 *
 * A backup of every changed plan is written to the current folder before any change.
 */
import dns from "dns";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import mongoose from "mongoose";

dns.setServers(["8.8.8.8", "1.1.1.1"]);
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

const APPLY = process.env.APPLY === "1";
const isZumba = (s: unknown) => /zumba/i.test(String(s || ""));

(async () => {
  await mongoose.connect(String(process.env.MONGO_URI));
  const plans = mongoose.connection.db!.collection("plans");

  console.log(APPLY ? "== APPLY ==" : "== DRY RUN (set APPLY=1 to write) ==");

  const docs = await plans.find({ services: { $regex: /zumba/i } }).toArray();
  const toChange: any[] = [];

  for (const doc of docs) {
    const counts: any[] = Array.isArray(doc.serviceClassCounts) ? doc.serviceClassCounts : [];
    const zumbaCounts = counts.filter((c) => isZumba(c?.service));
    const zumbaTotal = zumbaCounts.reduce((sum, c) => sum + Number(c?.classCountPerMonth || 0), 0);

    if (zumbaTotal > 0) {
      console.log(`SKIP  ${doc.name}: Zumba has ${zumbaTotal} classes/month, left alone`);
      continue;
    }

    const services = (doc.services as string[]).filter((s) => !isZumba(s));
    if (services.length === 0) {
      console.log(`SKIP  ${doc.name}: Zumba is its only service, left alone`);
      continue;
    }
    const serviceClassCounts = counts.filter((c) => !isZumba(c?.service));
    console.log(`${APPLY ? "WRITE" : "WOULD"} ${doc.name}: services`, doc.services, "->", services);
    toChange.push({ doc, services, serviceClassCounts });
  }

  if (APPLY && toChange.length) {
    const file = `plan-zumba-service-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    fs.writeFileSync(
      file,
      JSON.stringify(
        toChange.map(({ doc }) => ({
          _id: String(doc._id),
          name: doc.name,
          services: doc.services,
          serviceClassCounts: doc.serviceClassCounts,
        })),
        null,
        2,
      ),
    );
    console.log("Backup written:", file);

    for (const { doc, services, serviceClassCounts } of toChange) {
      // Guard: only update if the plan still has exactly the services we read.
      const res = await plans.updateOne(
        { _id: doc._id, services: doc.services },
        { $set: { services, serviceClassCounts, updatedAt: new Date() } },
      );
      console.log(`      ${doc.name}: matched ${res.matchedCount}, modified ${res.modifiedCount}`);
    }
  }

  const after = await plans.find({}).sort({ order: 1 }).toArray();
  console.log("\nNow:");
  for (const d of after) console.log(" ", d.name, JSON.stringify(d.services), "classes/month:", d.classCountPerMonth);

  await mongoose.disconnect();
})().catch(async (e) => {
  console.error(e);
  await mongoose.disconnect();
  process.exit(1);
});
