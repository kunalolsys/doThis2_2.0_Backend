import mongoose from "mongoose";
import FmsInstanceTask from "../models/FmsInstanceTask.js";
import FmsInstance from "../models/FmsInstance.js";
import FmsTemplate from "../models/FmsTemplate.js";
import OpenForm from "../models/OpenForm.js";
import FormSubmission from "../models/FormSubmission.js";
import { handleAsync } from "../utils/handleAsync.js";
import AppError from "../utils/AppError.js";
import FmsTask from "../models/FmsTask.js";
import User from "../models/User.js";
import {
  nextWorkingShiftDate,
  snapToShiftTime,
} from "../utils/dateCalculator.js";
import { generateRecurringFmsTasks } from "../cron/assignRecurringFmsTask.js";

// ─────────────────────────────────────────────────────────────────────────
// GET /api/fms-instance-tasks/:taskId/decision-info
// Frontend calls this when user clicks "Complete" on a task.
// Returns: hasDecision, decisionYesAction, linkedForm (if trigger_fms)
// ─────────────────────────────────────────────────────────────────────────
export const getDecisionInfo = handleAsync(async (req, res, next) => {
  const task = await FmsInstanceTask.findById(req.params.taskId)
    .populate("triggerFmsTemplate", "fmsId templateName fmsDuration")
    .lean();

  if (!task) return next(new AppError("Task not found", 404));

  // No decision → just complete normally
  if (!task.decisionStep) {
    return res.json({ success: true, data: { hasDecision: false } });
  }

  // For trigger_fms: find the OpenForm linked to that template
  let linkedForm = null;
  if (
    task.decisionYesAction === "trigger_fms" &&
    task.triggerFmsTemplate?._id
  ) {
    linkedForm = await OpenForm.findOne({
      linkedTemplate: task.triggerFmsTemplate._id,
      isActive: true,
      status: "published",
      isDeleted: false,
    })
      .select("_id formName slug formUrl fields")
      .lean();
  }

  return res.json({
    success: true,
    data: {
      hasDecision: true,
      decisionAnswer: task.decisionAnswer, // null = not yet answered
      decisionYesAction: task.decisionYesAction, // "terminate" | "trigger_fms"
      triggerFmsTemplate: task.triggerFmsTemplate,
      linkedForm, // null for terminate / no form
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────
// POST /api/fms-instance-tasks/:taskId/decision
//
// Body:
//   answer       "yes" | "no"
//   remark       string  (required on yes)
//   submissionId ObjectId (required when trigger_fms + linkedForm exists)
// ─────────────────────────────────────────────────────────────────────────
// export const submitDecision = handleAsync(async (req, res, next) => {
//   const { taskId } = req.params;
//   const { answer, remark, submissionId } = req.body;
//   const userId = req.cookies.userId || req.user?._id;

//   // 1. Basic validation
//   if (!["yes", "no"].includes(answer)) {
//     return next(new AppError('answer must be "yes" or "no"', 400));
//   }
//   if (answer === "yes" && !remark?.trim()) {
//     return next(new AppError("Remark is required when choosing Yes", 400));
//   }

//   // 2. Fetch and validate task
//   const task = await FmsInstanceTask.findById(taskId);
//   if (!task) return next(new AppError("Task not found", 404));
//   if (!task.decisionStep)
//     return next(new AppError("This task has no decision step", 400));
//   if (task.status === "Completed")
//     return next(new AppError("Task already completed", 400));
//   if (task.decisionAnswer !== null)
//     return next(new AppError("Decision already submitted", 400));

//   // ══════════════════════════════════════════════════════════════════
//   // ANSWER = "NO" → normal completion
//   // ══════════════════════════════════════════════════════════════════
//   if (answer === "no") {
//     task.decisionAnswer = "no";
//     task.decisionRemark = remark || null;
//     task.status = "Completed";
//     task.completedAt = new Date();
//     task.completedBy = userId;
//     await task.save();

//     return res.json({
//       success: true,
//       message: "Task completed successfully.",
//       data: { action: "completed" },
//     });
//   }

//   // ══════════════════════════════════════════════════════════════════
//   // ANSWER = "YES" + TERMINATE → stop the entire FMS instance
//   // ══════════════════════════════════════════════════════════════════
//   if (task.decisionYesAction === "terminate") {
//     task.decisionAnswer = "yes";
//     task.decisionRemark = remark;
//     task.status = "Completed";
//     task.completedAt = new Date();
//     task.completedBy = userId;
//     await task.save();

//     // Terminate the parent instance
//     const instance = await FmsInstance.findById(task.fmsInstanceId);
//     if (!instance) return next(new AppError("FMS instance not found", 404));

//     instance.status = "Stopped";
//     instance.isStopped = true;
//     instance.stoppedBy = userId;
//     instance.stoppedReason = remark;
//     await instance.save();

//     // Stop all remaining active tasks
//     await FmsInstanceTask.updateMany(
//       {
//         fmsInstanceId: task.fmsInstanceId,
//         _id: { $ne: task._id },
//         status: { $nin: ["Completed", "Stopped"] },
//       },
//       { $set: { status: "Stopped" } },
//     );

//     return res.json({
//       success: true,
//       message: "FMS instance terminated.",
//       data: {
//         action: "terminated",
//         instanceId: task.fmsInstanceId,
//         alertMessage: `FMS instance has been terminated. Reason: ${remark}`,
//       },
//     });
//   }

//   // ══════════════════════════════════════════════════════════════════
//   // ANSWER = "YES" + TRIGGER_FMS → launch a new FMS instance
//   // ══════════════════════════════════════════════════════════════════
//   if (task.decisionYesAction === "trigger_fms") {
//     if (!task.triggerFmsTemplate) {
//       return next(
//         new AppError("No FMS template configured on this decision step", 400),
//       );
//     }

//     const template = await FmsTemplate.findById(task.triggerFmsTemplate);
//     if (!template || template.isDeleted) {
//       return next(new AppError("Trigger FMS template not found", 404));
//     }

//     // Find linked OpenForm (if any)
//     const linkedForm = await OpenForm.findOne({
//       linkedTemplate: template._id,
//       isActive: true,
//       isDeleted: false,
//     });

//     // If form exists → submissionId is mandatory
//     if (linkedForm) {
//       if (!submissionId) {
//         return next(
//           new AppError(
//             "Form submission ID is required. Submit the linked form first.",
//             400,
//           ),
//         );
//       }
//       const submission = await FormSubmission.findById(submissionId);
//       if (!submission)
//         return next(new AppError("Form submission not found", 404));
//       if (String(submission.formId) !== String(linkedForm._id)) {
//         return next(
//           new AppError("Submission does not match the linked form", 400),
//         );
//       }
//       task.decisionSubmissionId = submission._id;
//     }

//     // Create the new FMS instance
//     const newInstance = await FmsInstance.create({
//       fmsTemplateId: template._id,
//       instanceName: template.templateName,
//       startDate: new Date(),
//       endDate:
//         template.fmsDuration === "Fixed Period" ? template.endDate : null,
//       fmsDuration: template.fmsDuration,
//       manager: template.manager,
//       srManager: template.srManager || null,
//       createdBy: userId,
//       triggerType: "DECISION_STEP",
//       formId: linkedForm?._id || null,
//       submissionId: submissionId || null,
//       status: "Ongoing",
//       runtimeContext: {
//         triggeredByTask: task._id,
//         triggeredByInstance: task.fmsInstanceId,
//         remark,
//       },
//     });

//     // Automatically trigger initial task creation for newly spawned FMS Instance
//     if (typeof generateRecurringFmsTasks === "function") {
//       await generateRecurringFmsTasks(newInstance._id);
//     }

//     // Mark current task complete
//     task.decisionAnswer = "yes";
//     task.decisionRemark = remark;
//     task.triggeredInstanceId = newInstance._id;
//     task.status = "Completed";
//     task.completedAt = new Date();
//     task.completedBy = userId;
//     await task.save();

//     return res.json({
//       success: true,
//       message: "New FMS instance triggered successfully.",
//       data: {
//         action: "triggered",
//         newInstanceId: newInstance._id,
//         templateName: template.templateName,
//         linkedFormSlug: linkedForm?.slug || null,
//         linkedFormUrl: linkedForm?.formUrl || null,
//       },
//     });
//   }

//   return next(
//     new AppError(`Unknown decisionYesAction: ${task.decisionYesAction}`, 400),
//   );
// });

export const submitDecision = handleAsync(async (req, res, next) => {
  const { taskId } = req.params;
  const { answer, remark, submissionId } = req.body;
  const userId = req.cookies?.userId || req.user?._id || null;

  // 1. Basic validation
  if (!["yes", "no"].includes(answer)) {
    return next(new AppError('answer must be "yes" or "no"', 400));
  }
  if (answer === "yes" && !remark?.trim()) {
    return next(new AppError("Remark is required when choosing Yes", 400));
  }

  // 2. Fetch and validate task
  const task = await FmsInstanceTask.findById(taskId);
  if (!task) return next(new AppError("Task not found", 404));
  if (!task.decisionStep)
    return next(new AppError("This task has no decision step", 400));
  if (task.status === "Completed")
    return next(new AppError("Task already completed", 400));
  if (task.decisionAnswer !== null)
    return next(new AppError("Decision already submitted", 400));

  const actorUserId = userId || task.assignedBy || task.assignedTo;

  // ══════════════════════════════════════════════════════════════════
  // ANSWER = "NO" → normal completion
  // ══════════════════════════════════════════════════════════════════
  if (answer === "no") {
    task.decisionAnswer = "no";
    task.decisionRemark = remark || null;
    task.notDoneRemark = remark || null;
    task.status = "Not Done";
    task.completedAt = new Date();
    task.completedBy = actorUserId;
    await task.save();

    return res.json({
      success: true,
      message: "Task marked Not Done.",
      data: { action: "Not Done" },
    });
  }

  // ══════════════════════════════════════════════════════════════════
  // ANSWER = "YES" + TERMINATE → stop the entire FMS instance
  // ══════════════════════════════════════════════════════════════════
  if (task.decisionYesAction === "terminate") {
    task.decisionAnswer = "yes";
    task.decisionRemark = remark;
    task.status = "Completed";
    task.isTerminated = true;
    task.completedAt = new Date();
    task.completedBy = actorUserId;
    await task.save();

    const instance = await FmsInstance.findById(task.fmsInstanceId);
    if (!instance) return next(new AppError("FMS instance not found", 404));

    instance.status = "Stopped";
    instance.isStopped = true;
    instance.stoppedBy = actorUserId;
    instance.isTerminated = true;
    instance.stoppedReason = remark;
    await instance.save();

    const updateResult = await FmsInstanceTask.updateMany(
      {
        fmsInstanceId: task.fmsInstanceId,
        _id: { $ne: task._id },
        status: { $nin: ["Completed", "Not Done"] },
      },
      {
        $set: {
          status: "Terminated",
          isTerminated: true,
        },
      },
    );

    console.log(
      `Updated ${updateResult.modifiedCount} remaining tasks to Terminated.`,
    );

    return res.json({
      success: true,
      message: "FMS instance terminated.",
      data: {
        action: "terminated",
        instanceId: task.fmsInstanceId,
        alertMessage: `FMS instance has been terminated. Reason: ${remark}`,
      },
    });
  }

  // ══════════════════════════════════════════════════════════════════
  // ANSWER = "YES" + TRIGGER_FMS
  // Source decided by task.triggerFormSource: "open_form" | "parent_form"
  // ══════════════════════════════════════════════════════════════════
  if (task.decisionYesAction === "trigger_fms") {
    if (!task.triggerFmsTemplate) {
      return next(
        new AppError("No FMS template configured on this decision step", 400),
      );
    }

    const template = await FmsTemplate.findById(
      task.triggerFmsTemplate,
    ).populate(["manager", "srManager"]);
    if (!template || template.isDeleted) {
      return next(new AppError("Trigger FMS template not found", 404));
    }

    // Fallback to template task's triggerFormSource if instance task has null
    let formSource = task.triggerFormSource;
    if (!formSource && task.fmsTaskId) {
      const tmplDef = await FmsTask.findById(task.fmsTaskId)
        .select("triggerFormSource")
        .lean();
      formSource = tmplDef?.triggerFormSource || "parent_form";
    }
    formSource = formSource || "parent_form";

    // ── OPEN FORM SOURCE ───────────────────────────────────────────
    // Open Form submission API already creates FmsInstance & tasks.
    // Do NOT create a duplicate instance or task here.
    if (formSource === "open_form") {
      const linkedForm = await OpenForm.findOne({
        linkedTemplate: template._id,
        status: "published",
        isActive: true,
        isDeleted: false,
      });

      if (!linkedForm) {
        return next(
          new AppError(
            `No active published form is linked to the FMS template "${template.templateName}". Please link and publish a form first.`,
            400,
          ),
        );
      }

      if (!submissionId) {
        return next(
          new AppError(
            `Form submission is required. Please complete and submit the linked form ("${linkedForm.formName}") first.`,
            400,
          ),
        );
      }

      const submission = await FormSubmission.findById(submissionId).lean();
      if (!submission) {
        return next(new AppError("Form submission not found", 404));
      }

      if (String(submission.formId) !== String(linkedForm._id)) {
        return next(
          new AppError("Submission does not match the linked form", 400),
        );
      }

      const existingInstance = await FmsInstance.findOne({
        submissionId: submission._id,
        fmsTemplateId: template._id,
      });

      task.triggerFormSource = "open_form";
      task.decisionSubmissionId = submission._id;
      task.triggeredInstanceId = existingInstance?._id || null;
      task.decisionAnswer = "yes";
      task.decisionRemark = remark;
      task.status = "Completed";
      task.completedAt = new Date();
      task.completedBy = actorUserId;
      await task.save();

      return res.json({
        success: true,
        message: `Decision completed. Linked Open Form "${linkedForm.formName}" handles the triggered FMS.`,
        data: {
          action: "triggered_fms",
          formSource: "open_form",
          triggerFmsTemplateId: template._id,
          templateName: template.templateName,
          triggeredInstanceId: existingInstance?._id || null,
          triggeredInstanceCode: existingInstance?.instanceId || null,
          linkedFormSlug: linkedForm.slug || null,
          linkedFormUrl: linkedForm.slug
            ? `/open-form/${linkedForm.slug}`
            : null,
        },
      });
    }

    // ── PARENT FORM SOURCE ─────────────────────────────────────────
    const toPlainObj = (val) => {
      if (!val) return {};
      if (val instanceof Map) return Object.fromEntries(val);
      return typeof val === "object" ? { ...val } : {};
    };

    let inheritedFormValues = {
      ...toPlainObj(task.submissionData),
      ...toPlainObj(task.formData),
    };

    const resolvedFormId = task.formId || null;
    const resolvedSubmissionId =
      submissionId && mongoose.Types.ObjectId.isValid(submissionId)
        ? submissionId
        : task.submissionId || null;

    if (resolvedSubmissionId && typeof FormSubmission !== "undefined") {
      const refSubmission =
        await FormSubmission.findById(resolvedSubmissionId).lean();
      if (refSubmission?.data && typeof refSubmission.data === "object") {
        inheritedFormValues = {
          ...inheritedFormValues,
          ...toPlainObj(refSubmission.data),
        };
      }
      task.decisionSubmissionId = refSubmission?._id || resolvedSubmissionId;
    }

    const appendedValues = { ...inheritedFormValues };

    task.submissionData = appendedValues;
    task.markModified("submissionData");

    // 1. Create new FmsInstance
    const now = new Date();
    const instanceEndDate =
      template.fmsDuration === "Fixed Period" && template.endDate
        ? new Date(template.endDate)
        : null;

    const triggeredInstance = await FmsInstance.create({
      fmsTemplateId: template._id,
      instanceName: template.templateName,
      startDate: now,
      endDate: instanceEndDate,
      manager: template.manager?._id || template.manager || actorUserId,
      srManager: template.srManager?._id || template.srManager || null,
      createdBy: actorUserId,
      fmsDuration: template.fmsDuration,
      status:
        instanceEndDate && now > instanceEndDate ? "Completed" : "Ongoing",
      triggerType: "TRIGGER_FMS",
      formId: resolvedFormId,
      submissionId: resolvedSubmissionId,
      runtimeContext: appendedValues,
    });

    // 2. Create FmsInstanceTask records for non-recurring tasks
    const templateTasks = await FmsTask.find({
      fmsTemplateId: template._id,
    }).sort("taskId");
    const RECURRING_FREQUENCIES = ["Daily", "Weekly", "Monthly"];

    let hasRecurringTasks = false;

    for (const tmplTask of templateTasks) {
      if (RECURRING_FREQUENCIES.includes(tmplTask.frequency)) {
        hasRecurringTasks = true;
        continue;
      }

      const doer = await User.findById(tmplTask.assignedTo)
        .populate("assignShift")
        .lean();

      const taskDeptContext =
        tmplTask.departmentOfAssignToUser || doer?.department || doer?._id;

      let plannedStartDate = now;
      let plannedDueDate = null;

      if (doer?.assignShift) {
        const shiftStart = await nextWorkingShiftDate(
          now,
          doer.assignShift._id,
          {},
          taskDeptContext,
        );
        plannedStartDate = shiftStart;
        plannedDueDate =
          tmplTask.frequency === "Anytime" && instanceEndDate
            ? snapToShiftTime(instanceEndDate, doer.assignShift, false)
            : snapToShiftTime(shiftStart, doer.assignShift, false);
      }

      const isChildDecisionStep =
        tmplTask.decisionStep === true ||
        tmplTask.decisionStep === "yes" ||
        tmplTask.decisionStep === "true";

      const mergedChildFormData = {
        ...appendedValues,
        ...toPlainObj(tmplTask.formData),
      };

      const childInstanceTask = new FmsInstanceTask({
        fmsInstanceId: triggeredInstance._id,
        fmsTaskId: tmplTask._id,
        formId: resolvedFormId,
        submissionId: resolvedSubmissionId,
        submissionData: appendedValues,
        formData: mergedChildFormData,
        taskId: tmplTask.taskId,
        description: tmplTask.description,
        departmentOfAssignToUser:
          tmplTask.departmentOfAssignToUser || task.departmentOfAssignToUser,
        assignedTo: tmplTask.assignedTo,
        assignedBy: tmplTask.assignedBy || actorUserId,
        frequency: tmplTask.frequency,
        xValue: tmplTask.xValue,
        isDependent: Boolean(tmplTask.isDependent),
        dependentOn: tmplTask.dependentOn || null,
        startTimeSetting: tmplTask.startTimeSetting || null,
        taskEndDays: tmplTask.taskEndDays || 0,
        plannedStartDate,
        plannedDueDate,
        status:
          tmplTask.startTimeSetting === "actual-to-planned"
            ? "Upcoming"
            : "Pending",
        isVisible: false,
        updatedBy: actorUserId,
        decisionStep: isChildDecisionStep,
        decisionYesAction: isChildDecisionStep
          ? tmplTask.decisionYesAction || null
          : null,
        triggerFmsTemplate:
          isChildDecisionStep && tmplTask.decisionYesAction === "trigger_fms"
            ? tmplTask.triggerFmsTemplate || null
            : null,
        triggerFormSource:
          isChildDecisionStep && tmplTask.decisionYesAction === "trigger_fms"
            ? tmplTask.triggerFormSource || "parent_form"
            : null,
        decisionAnswer: null,
        decisionRemark: null,
        decisionSubmissionId: null,
        triggeredInstanceId: null,
        checklist: tmplTask.checklist || [],
        createdForm: tmplTask.createdForm || [],
      });

      await childInstanceTask.save();
    }

    // 3. Immediately generate recurring tasks (Daily / Weekly / Monthly)
    if (hasRecurringTasks) {
      await generateRecurringFmsTasks(triggeredInstance._id);
      console.log(
        `🔁 Recurring tasks generated for triggered instance ${triggeredInstance._id}`,
      );
    }

    await FmsTemplate.findByIdAndUpdate(template._id, { isLaunched: true });

    // 4. Mark current decision task complete & link triggeredInstanceId
    task.triggerFormSource = "parent_form";
    task.triggeredInstanceId = triggeredInstance._id;
    task.decisionAnswer = "yes";
    task.decisionRemark = remark;
    task.status = "Completed";
    task.completedAt = new Date();
    task.completedBy = actorUserId;
    await task.save();

    return res.json({
      success: true,
      message: `Decision processed and FMS "${template.templateName}" triggered successfully.`,
      data: {
        action: "triggered_fms",
        formSource: "parent_form",
        triggerFmsTemplateId: template._id,
        templateName: template.templateName,
        triggeredInstanceId: triggeredInstance._id,
        triggeredInstanceCode: triggeredInstance.instanceId,
        triggeredInstanceName: triggeredInstance.instanceName,
        parentFormId: resolvedFormId,
        parentSubmissionId:
          resolvedSubmissionId || task.decisionSubmissionId || null,
        appendedFormValues: appendedValues,
        linkedFormSlug: null,
        linkedFormUrl: null,
      },
    });
  }

  return next(
    new AppError(`Unknown decisionYesAction: ${task.decisionYesAction}`, 400),
  );
});
