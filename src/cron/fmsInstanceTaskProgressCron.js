import cron from "node-cron";
import FmsInstance from "../models/FmsInstance.js";
import FmsInstanceTask from "../models/FmsInstanceTask.js";
import { isFmsTaskFullyComplete } from "../utils/fmsTaskValidator.js";

let isRunning = false;

export const updateInstanceProgress = async (instanceId = null) => {
  // Overlap guard sirf full cron run ke liye
  if (!instanceId && isRunning) {
    console.log("⏭️ FMS Instance Progress Cron already running, skipping...");
    return;
  }

  if (!instanceId) isRunning = true;

  try {
    const query = instanceId
      ? { _id: instanceId, isStopped: { $ne: true } }
      : {
          status: { $in: ["Upcoming", "Ongoing", "InProcess"] },
          isStopped: { $ne: true },
        };

    const instances = await FmsInstance.find(query);
    console.log(`📊 Found ${instances.length} FMS instances to process`);

    for (let i = 0; i < instances.length; i++) {
      const instance = instances[i];

      if (instance.status === "Onhold" || instance.status === "Stopped") {
        console.log(`⏸️ Skipping ${instance.instanceId} (${instance.status})`);
        continue;
      }

      const allTasks = await FmsInstanceTask.find({
        fmsInstanceId: instance._id,
      })
        .select("status")
        .lean();

      if (allTasks.length === 0) {
        console.log(`⏭️ Skipping ${instance.instanceId} - no tasks`);
        continue;
      }

      const completedTasks = allTasks.filter(
        (task) => task.status === "Completed",
      ).length;
      const totalTasks = allTasks.length;
      const rate = totalTasks
        ? Math.round((completedTasks / totalTasks) * 100)
        : 0;

      console.log(
        `📊 ${instance.instanceId}: ${completedTasks}/${totalTasks} completed (${rate}%)`,
      );

      const isFinalState =
        instance.status === "Completed" || instance.status === "InProcess";
      const timelessInstance = instance.fmsDuration === "Timeless";

      if (rate === 100 && !isFinalState) {
        instance.status = timelessInstance ? "InProcess" : "Completed";
        console.log(`🏆 Instance ${instance.instanceId} AUTO-COMPLETED! 🎉`);
      }

      instance.progress = {
        totalTasks,
        completedTasks,
        rate,
        lastUpdated: new Date(),
      };

      await instance.save();
      console.log(`✅ ${instance.instanceId} updated: ${rate}%`);
    }
  } catch (err) {
    console.error("❌ Error in updateInstanceProgress:", err);
  } finally {
    if (!instanceId) isRunning = false;
  }
};

// Schedule: every 5 minutes
const startFMSProgressCronJobs = () => {
  cron.schedule("*/5 * * * *", () => updateInstanceProgress(), {
    timezone: "Asia/Kolkata",
  });
  console.log(
    "🔄 FMS Instance Progress Cron scheduled: Every 5 minutes (*/5 * * * *)",
  );
};

export default startFMSProgressCronJobs;
