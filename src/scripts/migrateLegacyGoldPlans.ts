/**
 * Move members still stored on the retired "gold-mixed" / "gold-zumba" plans
 * to "gold-yoga".
 *
 * Why: Zumba was retired and both plans were folded into Gold Yoga. The app
 * only converts a member when they open their class list
 * (userController -> migrateLegacyZumbaUser + save), so members who have not
 * opened it since (e.g. Jagtar Aulukh, last updated 10 Mar 2026) still show
 * "gold-mixed" in the database and admin exports.
 *
 * What: for every user with plan gold-mixed or gold-zumba, applies exactly the
 * same conversion as migrateLegacyZumbaUser:
 *   plan                        -> gold-yoga
 *   classCredits.yoga           += classCredits.zumba,         zumba -> 0
 *   overAllclassCredits.yoga    += overAllclassCredits.zumba,  zumba -> 0
 *   totalClassCredits           =  classCredits.yoga + specialty
 * Subscription dates/status and Stripe are not touched. Nothing is deleted.
 * Each update is guarded on the plan and credits still being what was read,
 * so a member converted by the app in the meantime is skipped. Re-runnable.
 *
 * Dry run (default):  npx ts-node --transpile-only src/scripts/migrateLegacyGoldPlans.ts
 * Only some emails:   $env:EMAILS="a@x.com,b@y.com"; npx ts-node ...
 * Apply:              $env:APPLY="1"; npx ts-node --transpile-only src/scripts/migrateLegacyGoldPlans.ts
 */
import dns from "dns";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { migrateLegacyZumbaCredits } from "../utils/zumbaMigration";

dns.setServers(["8.8.8.8", "1.1.1.1"]);
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

const APPLY = process.env.APPLY === "1";
const LEGACY = ["gold-mixed", "gold-zumba"];
const EMAILS = (process.env.EMAILS || "")
  .split(",")
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean);

(async () => {
  await mongoose.connect(String(process.env.MONGO_URI));
  const users = mongoose.connection.db!.collection("users");
  console.log(`DB: ${mongoose.connection.db!.databaseName}`);
  console.log(APPLY ? "== APPLY ==" : "== DRY RUN (set APPLY=1 to write) ==");

  const filter: any = { plan: { $in: LEGACY } };
  if (EMAILS.length) filter.email = { $in: EMAILS };
  const docs = await users
    .find(filter)
    .project({ email: 1, plan: 1, classCredits: 1, overAllclassCredits: 1, totalClassCredits: 1, "subscription.status": 1 })
    .toArray();

  console.log(`Members on ${LEGACY.join("/")}: ${docs.length}`);
  if (!docs.length) return mongoose.disconnect();

  if (APPLY) {
    const file = `legacy-gold-plans-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    fs.writeFileSync(file, JSON.stringify(docs, null, 2));
    console.log("Backup:", path.resolve(file));
  }

  let changed = 0;
  let skipped = 0;
  for (const u of docs) {
    const cc = migrateLegacyZumbaCredits(u.classCredits);
    const oc = migrateLegacyZumbaCredits(u.overAllclassCredits);
    const total = cc.yoga + cc.specialty;
    const line =
      `${String(u.email).padEnd(40)} ${String(u.subscription?.status || "-").padEnd(9)} ` +
      `${u.plan} -> gold-yoga | credits yoga ${u.classCredits?.yoga ?? 0}+zumba ${u.classCredits?.zumba ?? 0} -> ${cc.yoga}`;

    if (!APPLY) {
      console.log("WOULD ", line);
      continue;
    }

    const set: any = { plan: "gold-yoga", totalClassCredits: total };
    if (u.classCredits) {
      set["classCredits.yoga"] = cc.yoga;
      set["classCredits.zumba"] = 0;
      set["classCredits.specialty"] = cc.specialty;
    }
    if (u.overAllclassCredits) {
      set["overAllclassCredits.yoga"] = oc.yoga;
      set["overAllclassCredits.zumba"] = 0;
      set["overAllclassCredits.specialty"] = oc.specialty;
    }
    const res = await users.updateOne(
      {
        _id: u._id,
        plan: u.plan,
        "classCredits.yoga": u.classCredits?.yoga,
        "classCredits.zumba": u.classCredits?.zumba,
      },
      { $set: set },
    );
    if (res.modifiedCount === 1) {
      changed++;
      console.log("DONE  ", line);
    } else {
      skipped++;
      console.log("SKIP  ", line, "(changed since read)");
    }
  }

  if (APPLY) {
    console.log(`Updated ${changed}, skipped ${skipped}.`);
    console.log("Still on legacy plans:", await users.countDocuments({ plan: { $in: LEGACY } }));
  }
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
