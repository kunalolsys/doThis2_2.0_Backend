import cron from "node-cron";
import moment from "moment-timezone"; // Use moment-timezone
import { RecurringTask, DelegationTask } from "../models/Task.js";
import User from "../models/User.js";
import {
  nextWorkingShiftDate,
  addWorkingDays,
  isWorkingDay,
  snapToShiftTime,
  isHoliday,
} from "../utils/dateCalculator.js";
import { format } from "date-fns";
import { sendNotification } from "../services/telegram/services/taskTelegramService.js";
import { taskAssignedTemplate } from "../services/templates/taskAssignedTemp.js";
import sendEmail from "../services/emailService.js";

// Helper: Check if a given IST date matches the frequency criteria (ALL frequencies)
const isTaskDueOnDate = (task, targetMoment) => {
  const target = targetMoment.clone().tz("Asia/Kolkata").startOf("day");
  const start = moment(task.startDate).tz("Asia/Kolkata").startOf("day");

  if (target.isBefore(start)) return false;
  if (
    task.endDate &&
    target.isAfter(moment(task.endDate).tz("Asia/Kolkata").endOf("day"))
  ) {
    return false;
  }

  const monthDay = Math.min(start.date(), target.daysInMonth());

  switch (task.frequency) {
    case "Daily":
      return true;

    case "Weekly": {
      const currentDayName = target.format("dddd").toLowerCase();
      return (
        Array.isArray(task.weekDays) && task.weekDays.includes(currentDayName)
      );
    }

    case "Bi-weekly": {
      if (!task.weekStartDay) return false;

      const days = [
        "sunday",
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
      ];

      const startDay = days.indexOf(task.weekStartDay.toLowerCase());
      const offset = Number(task.repeatAfter || 0);

      if (offset < 0 || offset > 6) return false;

      const secondDay = (startDay + offset) % 7;
      const targetDay = target.day();

      return targetDay === startDay || targetDay === secondDay;
    }

    case "Fortnightly": {
      const daysDiff = target.diff(start, "days");
      return daysDiff % 14 === 0;
    }

    case "Monthly":
      return target.date() === monthDay;

    case "Quarterly": {
      const qDiff =
        (target.year() - start.year()) * 12 + (target.month() - start.month());
      return qDiff % 3 === 0 && target.date() === monthDay;
    }

    case "Half Yearly": {
      const hDiff =
        (target.year() - start.year()) * 12 + (target.month() - start.month());
      return hDiff % 6 === 0 && target.date() === monthDay;
    }

    case "Yearly":
      return target.month() === start.month() && target.date() === monthDay;

    default:
      return false;
  }
};

// Helper: Collect today's due date + any missed due dates from recent days (so Sunday/holiday tasks aren't lost)
const getDueDatesToProcess = (task, nowIST) => {
  const dueDates = [];

  if (isTaskDueOnDate(task, nowIST)) {
    dueDates.push(nowIST.clone().startOf("day"));
  }

  // Lookback window: Monthly/Quarterly/Half Yearly/Yearly ke liye 7 din ka catch-up
  const lookbackDays = task.frequency === "Daily" ? 0 : 7;
  for (let i = 1; i <= lookbackDays; i++) {
    const candidate = nowIST.clone().subtract(i, "days").startOf("day");
    if (isTaskDueOnDate(task, candidate)) {
      dueDates.push(candidate);
    }
  }

  return dueDates.reverse();
};

// Main Job - WORKSHIFT & DEPARTMENT AWARE
export const generateRecurringTasks = async (recurringTaskId = null) => {
  console.log("recurringTaskId:", recurringTaskId);
  console.log("⏳ Cron: WorkShift-Aware Recurring Tasks Started...");

  try {
    // 1. Get exact current time in IST
    const nowIST = moment().tz("Asia/Kolkata");
    const todayStr = nowIST.format("YYYY-MM-DD");

    const query = { isDeleted: { $ne: true } };
    if (recurringTaskId) {
      query._id = recurringTaskId;
    }

    const recurringTasks = await RecurringTask.find(query).lean();
    let createdCount = 0;

    for (const task of recurringTasks) {
      // 🔒 ISOLATION: Har task ke liye alag try...catch lagaya hai
      // taaki ek task ke fail hone se baaki ke tasks na ruken.
      try {
        const dueMoments = getDueDatesToProcess(task, nowIST);
        if (dueMoments.length === 0) continue;

        if (!task.assignedTo) {
          console.log(`⚠️ Skipping ${task.TaskId}: No assignedTo user ID`);
          continue;
        }

        // CHECK USER WORKSHIFT FOR TODAY
        const assignedUser = await User.findById(task.assignedTo)
          .populate("assignShift")
          .lean();

        if (!assignedUser?.assignShift) {
          console.log(
            `⚠️ Skipping ${task.TaskId}: No workshift for user ${task.assignedTo}`,
          );
          continue;
        }

        const workShift = assignedUser.assignShift;
        const taskDeptId = task.departmentOfAssignToUser || task.assignedTo;

        // Aaj working day hai ya nahi (agar aaj holiday/non-working hai to skip nahi, next working day lo)
        const baseTodayDate = nowIST.clone().startOf("day").toDate();
        let todayShiftStart = await nextWorkingShiftDate(
          baseTodayDate,
          workShift._id,
          {},
          taskDeptId,
        );

        let guard = 0;
        while (guard < 14) {
          const checkHoliday = await isHoliday(todayShiftStart, taskDeptId);
          const checkWorking = await isWorkingDay(
            todayShiftStart,
            workShift,
            taskDeptId,
          );
          if (!checkHoliday && checkWorking) break;

          const nextBase = moment(todayShiftStart)
            .tz("Asia/Kolkata")
            .add(1, "day")
            .startOf("day")
            .toDate();
          todayShiftStart = await nextWorkingShiftDate(
            nextBase,
            workShift._id,
            {},
            taskDeptId,
          );
          guard++;
        }

        const assignedByUser = await User.findById(task.assignedBy)
          .select("name email")
          .lean();
        const assignedToUser = await User.findById(task.assignedTo)
          .select("name email")
          .lean();

        for (const dueMoment of dueMoments) {
          const dueDateStr = dueMoment.format("YYYY-MM-DD");
          const instanceKey = `${task._id}_${dueDateStr}`;

          // Prevent duplicate
          const alreadyExists = await DelegationTask.findOne({
            instanceKey,
          }).lean();
          if (alreadyExists) {
            console.log(
              `⏭️ Skip duplicate/deleted instance: ${task.TaskId} [Key: ${instanceKey}]`,
            );
            continue;
          }

          const effectiveStart = new Date(todayShiftStart);

          if (task.endDate) {
            const endDate = moment(task.endDate)
              .tz("Asia/Kolkata")
              .endOf("day")
              .toDate();
            if (effectiveStart > endDate) {
              console.log(`⏭️ Skip ${task.TaskId}: shifted beyond endDate`);
              continue;
            }
          }

          let shiftDueEnd;

          if (task.taskEndDays) {
            shiftDueEnd = await addWorkingDays(
              effectiveStart,
              task.taskEndDays,
              workShift._id,
              {},
              taskDeptId,
            );
          } else if (task.endDate) {
            shiftDueEnd = new Date(effectiveStart);
            const recurringEnd = new Date(task.endDate);

            shiftDueEnd.setHours(
              recurringEnd.getHours(),
              recurringEnd.getMinutes(),
              recurringEnd.getSeconds(),
              recurringEnd.getMilliseconds(),
            );
          } else {
            shiftDueEnd = snapToShiftTime(effectiveStart, workShift, false);
          }

          const newDelegation = new DelegationTask({
            title: task.title,
            description: task.description,
            assignedTo: task.assignedTo,
            assignedBy: task.assignedBy,
            departmentOfAssignToUser: task.departmentOfAssignToUser,
            startDate: effectiveStart,
            dueDate: shiftDueEnd,
            recurrenceTaskId: task._id,
            recurringRefId: task.TaskId,
            instanceKey: instanceKey,
            frequency: task.frequency,
            checklist:
              task.checklist?.map((item) => ({
                ...item,
                isCompleted: false,
              })) || [],
            status: "Pending",
            isVisible: false,
            attachmentFile: task.attachmentFile || [],
            currentHolder: task.assignedTo,
            distributionStatus: "Awaiting Distribution",
            delegationFlowEnabled: true,
            isDeleted: false,
          });

          await newDelegation.save();
          createdCount++;

          // Non-blocking Async Notifications
          try {
            sendNotification({
              type: "TASK_ASSIGNED",
              task: newDelegation,
              actor: assignedByUser,
            }).catch((e) =>
              console.error(
                `Telegram Notif Error for ${newDelegation.TaskId}:`,
                e.message,
              ),
            );

            if (assignedToUser?.email) {
              const emailTemplate = taskAssignedTemplate({
                userName: assignedToUser?.name,
                taskId: newDelegation.TaskId,
                title: newDelegation.title,
                description: newDelegation.description,
                dueDate: newDelegation.dueDate
                  ? new Date(newDelegation.dueDate).toLocaleString("en-IN", {
                      timeZone: "Asia/Kolkata",
                    })
                  : "N/A",
                assignedBy: assignedByUser?.name,
              });

              sendEmail({
                to: assignedToUser.email,
                subject: emailTemplate.subject,
                html: emailTemplate.html,
              }).catch((e) =>
                console.error(
                  `Email Error for ${newDelegation.TaskId}:`,
                  e.message,
                ),
              );
            }
          } catch (notifErr) {
            console.error("Notification trigger error:", notifErr);
          }

          console.log(
            `✅ Generated ${newDelegation.TaskId} (${task.frequency}, due=${dueDateStr}, run=${todayStr}) → ${format(
              effectiveStart,
              "yyyy-MM-dd HH:mm",
            )} to ${format(shiftDueEnd, "yyyy-MM-dd HH:mm")}`,
          );
        }
      } catch (singleTaskError) {
        console.error(
          `❌ Error processing task ${task?.TaskId || task?._id}:`,
          singleTaskError,
        );
      }
    }

    console.log(
      `✅ Cron Complete: ${createdCount} workshift-aware tasks generated`,
    );
  } catch (error) {
    console.error("❌ Fatal Cron Error:", error);
  }
};

const startCronJobs = () => {
  // Subah 09:00 AM IST Backup / Sync Schedule (Optional)
  cron.schedule(
    "0 9 * * *",
    () => {
      console.log("⏰ Running 09:00 AM Task Generation Sync...");
      generateRecurringTasks(null);
    },
    {
      timezone: "Asia/Kolkata",
    },
  );

  console.log("🔄 Recurring Cron scheduled: Daily 09:00 AM IST");
};

export default startCronJobs;
