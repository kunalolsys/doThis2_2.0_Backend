import moment from "moment-timezone";
import XLSX from "xlsx";
import { RecurringTask, DelegationTask } from "../models/Task.js";
import User from "../models/User.js";
import { isHoliday, isWorkingDay } from "../utils/dateCalculator.js";

const TZ = "Asia/Kolkata";

const isTaskDueOnDate = (task, targetMoment) => {
  const target = targetMoment.clone().tz(TZ).startOf("day");
  const start = moment(task.startDate).tz(TZ).startOf("day");

  if (target.isBefore(start)) return false;
  if (
    task.endDate &&
    target.isAfter(moment(task.endDate).tz(TZ).endOf("day"))
  ) {
    return false;
  }

  const monthDay = Math.min(start.date(), target.daysInMonth());

  switch (task.frequency) {
    case "Daily":
      return true;
    case "Weekly": {
      const dayName = target.format("dddd").toLowerCase();
      return Array.isArray(task.weekDays) && task.weekDays.includes(dayName);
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
      return target.day() === startDay || target.day() === secondDay;
    }
    case "Fortnightly":
      return target.diff(start, "days") % 14 === 0;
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

const buildMissingRecurringReport = async (queryParams = {}) => {
  const nowIST = moment().tz(TZ);
  const targetYear = Number(queryParams.year) || nowIST.year();
  const excludeDaily = queryParams.excludeDaily === "true";
  const excludeNonWorking = queryParams.excludeNonWorking === "true";

  const fromMoment = queryParams.from
    ? moment.tz(queryParams.from, "YYYY-MM-DD", TZ).startOf("day")
    : moment.tz(`${targetYear}-01-01`, "YYYY-MM-DD", TZ).startOf("day");

  const toMoment = queryParams.to
    ? moment.tz(queryParams.to, "YYYY-MM-DD", TZ).startOf("day")
    : nowIST.clone().startOf("day");

  if (
    !fromMoment.isValid() ||
    !toMoment.isValid() ||
    fromMoment.isAfter(toMoment)
  ) {
    const err = new Error("Invalid from/to date range");
    err.statusCode = 400;
    throw err;
  }

  const spanDays = toMoment.diff(fromMoment, "days");
  if (spanDays > 367) {
    const err = new Error("Date range cannot exceed 1 year");
    err.statusCode = 400;
    throw err;
  }

  const taskFilter = { isDeleted: { $ne: true } };
  if (excludeDaily) {
    taskFilter.frequency = { $ne: "Daily" };
  }

  const recurringTasks = await RecurringTask.find(taskFilter).lean();
  if (!recurringTasks.length) {
    return {
      year: targetYear,
      range: {
        from: fromMoment.format("YYYY-MM-DD"),
        to: toMoment.format("YYYY-MM-DD"),
      },
      missing: [],
    };
  }

  const dateList = [];
  for (
    let cursor = fromMoment.clone();
    !cursor.isAfter(toMoment);
    cursor.add(1, "day")
  ) {
    dateList.push(cursor.format("YYYY-MM-DD"));
  }

  const candidateKeys = [];
  const taskDueDatesMap = new Map();

  for (const task of recurringTasks) {
    const dueDates = [];
    for (const dateStr of dateList) {
      const m = moment.tz(dateStr, "YYYY-MM-DD", TZ);
      if (isTaskDueOnDate(task, m)) {
        dueDates.push(dateStr);
        candidateKeys.push(`${task._id}_${dateStr}`);
      }
    }
    if (dueDates.length) {
      taskDueDatesMap.set(String(task._id), dueDates);
    }
  }

  const existingMap = new Map();
  const chunkSize = 5000;
  for (let i = 0; i < candidateKeys.length; i += chunkSize) {
    const chunk = candidateKeys.slice(i, i + chunkSize);
    const existingDocs = await DelegationTask.find(
      { instanceKey: { $in: chunk } },
      { instanceKey: 1, isDeleted: 1 },
    ).lean();

    for (const doc of existingDocs) {
      existingMap.set(doc.instanceKey, doc);
    }
  }

  const userIds = [
    ...new Set(
      recurringTasks.map((t) => String(t.assignedTo || "")).filter(Boolean),
    ),
  ];

  const users = await User.find({ _id: { $in: userIds } })
    .select("name email phone mobile_number assignShift department")
    .populate("assignShift")
    .lean();

  const userMap = new Map(users.map((u) => [String(u._id), u]));

  const dayCheckCache = new Map();
  const getDayStatus = async (dateStr, workShift, deptId) => {
    const shiftId = String(workShift?._id || "");
    const key = `${deptId}|${shiftId}|${dateStr}`;
    if (dayCheckCache.has(key)) return dayCheckCache.get(key);

    const dt = moment.tz(dateStr, "YYYY-MM-DD", TZ).toDate();
    const holiday = await isHoliday(dt, deptId);
    const working = await isWorkingDay(dt, workShift, deptId);
    const result = { holiday, working };
    dayCheckCache.set(key, result);
    return result;
  };

  const missing = [];

  for (const task of recurringTasks) {
    const dueDates = taskDueDatesMap.get(String(task._id));
    if (!dueDates?.length) continue;

    const user = task.assignedTo ? userMap.get(String(task.assignedTo)) : null;
    const workShift = user?.assignShift || null;
    const deptId = task.departmentOfAssignToUser || task.assignedTo;

    for (const dateStr of dueDates) {
      const instanceKey = `${task._id}_${dateStr}`;
      const existing = existingMap.get(instanceKey);

      if (existing && !existing.isDeleted) continue;

      let reason = "NOT_GENERATED";
      if (existing?.isDeleted) {
        reason = "DELETED_INSTANCE";
      } else if (!task.assignedTo) {
        reason = "MISSING_ASSIGNED_TO";
      } else if (!workShift) {
        reason = "MISSING_WORKSHIFT";
      } else {
        const { holiday, working } = await getDayStatus(
          dateStr,
          workShift,
          deptId,
        );
        if (holiday) reason = "HOLIDAY";
        else if (!working) reason = "NON_WORKING_DAY";
      }

      if (
        excludeNonWorking &&
        (reason === "HOLIDAY" || reason === "NON_WORKING_DAY")
      ) {
        continue;
      }

      missing.push({
        taskId: task.TaskId || "-",
        title: task.title || "-",
        frequency: task.frequency || "-",
        dueDate: dateStr,
        reason,
        assignedToName: user?.name || "Unassigned",
        assignedToEmail: user?.email || "-",
        assignedToMobile: user?.mobile_number || user?.phone || "-",
        department: task.departmentOfAssignToUser
          ? String(task.departmentOfAssignToUser)
          : user?.department
            ? String(user.department)
            : "-",
      });
    }
  }

  return {
    year: targetYear,
    range: {
      from: fromMoment.format("YYYY-MM-DD"),
      to: toMoment.format("YYYY-MM-DD"),
    },
    missing,
  };
};

export const getMissingRecurringTasks = async (req, res) => {
  try {
    const report = await buildMissingRecurringReport(req.query);
    return res.json({
      success: true,
      year: report.year,
      range: report.range,
      count: report.missing.length,
      data: report.missing,
    });
  } catch (err) {
    const status = err.statusCode || 500;
    console.error("Error finding missing recurring tasks:", err);
    return res.status(status).json({
      success: false,
      message: status === 400 ? err.message : "Server error",
    });
  }
};

export const downloadMissingRecurringTasksLog = async (req, res) => {
  try {
    const report = await buildMissingRecurringReport(req.query);
    const lines = [
      "MISSING RECURRING TASKS LOG",
      `Year: ${report.year} | Range: ${report.range.from} to ${report.range.to} | Total: ${report.missing.length}`,
      `Generated At (IST): ${moment().tz(TZ).format("YYYY-MM-DD HH:mm:ss")}`,
      "=".repeat(100),
      ...report.missing.map(
        (m, idx) =>
          `${idx + 1}. [${m.dueDate}] ${m.taskId} | ${m.title} | Freq: ${m.frequency} | Reason: ${m.reason} | Assignee: ${m.assignedToName} <${m.assignedToEmail}> (${m.assignedToMobile}) | Dept: ${m.department}`,
      ),
    ];

    const filename = `missing-recurring-tasks-${report.range.from}-to-${report.range.to}.log`;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.send(lines.join("\n"));
  } catch (err) {
    const status = err.statusCode || 500;
    console.error("Error generating missing tasks log:", err);
    return res.status(status).json({
      success: false,
      message: status === 400 ? err.message : "Server error",
    });
  }
};

export const exportMissingRecurringTasksExcel = async (req, res) => {
  try {
    const report = await buildMissingRecurringReport(req.query);

    const detailRows = report.missing.map((item, idx) => ({
      "Sr. No.": idx + 1,
      "Assigned To Name": item.assignedToName,
      "Assigned To Email": item.assignedToEmail,
      "Assigned To Mobile": item.assignedToMobile,
      Department: item.department,
      "Task Code": item.taskId,
      Title: item.title,
      Frequency: item.frequency,
      "Due Date": item.dueDate,
      Reason: item.reason,
    }));

    const reasonCounts = report.missing.reduce((acc, item) => {
      acc[item.reason] = (acc[item.reason] || 0) + 1;
      return acc;
    }, {});

    const summaryRows = [
      { Metric: "Year", Value: report.year },
      { Metric: "From Date", Value: report.range.from },
      { Metric: "To Date", Value: report.range.to },
      { Metric: "Total Missing Tasks", Value: report.missing.length },
      ...Object.entries(reasonCounts).map(([reason, count]) => ({
        Metric: `Reason: ${reason}`,
        Value: count,
      })),
    ];

    const workbook = XLSX.utils.book_new();

    // 1st Sheet: Actual records (open karte hi yahi dikhegi)
    const detailSheet = XLSX.utils.json_to_sheet(
      detailRows.length
        ? detailRows
        : [
            {
              "Sr. No.": "",
              "Assigned To Name": "",
              "Assigned To Email": "",
              "Assigned To Mobile": "",
              Department: "",
              "Task Code": "",
              Title: "",
              Frequency: "",
              "Due Date": "",
              Reason: "",
            },
          ],
    );
    detailSheet["!cols"] = [
      { wch: 8 },
      { wch: 24 },
      { wch: 30 },
      { wch: 18 },
      { wch: 22 },
      { wch: 14 },
      { wch: 34 },
      { wch: 14 },
      { wch: 14 },
      { wch: 22 },
    ];
    XLSX.utils.book_append_sheet(workbook, detailSheet, "Missing Tasks");

    // 2nd Sheet: Summary
    const summarySheet = XLSX.utils.json_to_sheet(summaryRows);
    summarySheet["!cols"] = [{ wch: 30 }, { wch: 24 }];
    XLSX.utils.book_append_sheet(workbook, summarySheet, "Summary");

    const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
    const filename = `missing-recurring-tasks-${report.range.from}-to-${report.range.to}.xlsx`;

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.send(buffer);
  } catch (err) {
    const status = err.statusCode || 500;
    console.error("Error exporting missing tasks excel:", err);
    return res.status(status).json({
      success: false,
      message: status === 400 ? err.message : "Server error",
    });
  }
};