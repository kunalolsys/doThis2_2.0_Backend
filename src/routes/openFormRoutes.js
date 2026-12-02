import express from "express";
import multer from "multer";
import { authenticateJWT } from "../middleware/authMiddleware.js";
import { openFormUpload } from "../middleware/upload.js";
import {
  createOpenForm,
  deleteOpenForm,
  getAllOpenForms,
  getFormSubmissions,
  getOpenForm,
  getSubmissionDetails,
  submitOpenForm,
  updateOpenForm,
  verifyOpenFormUser,
} from "../controllers/openFormController.js";
import { updateFormSubmissionResponse } from "../controllers/updateFormSubmissionResponse.js";

const router = express.Router();

// Middleware wrapper to catch Multer 1MB limit cleanly
const handleOpenFormFiles = (req, res, next) => {
  openFormUpload(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({
          success: false,
          message: "File size exceeds the 1MB maximum limit.",
        });
      }
      return res.status(400).json({ success: false, message: err.message });
    } else if (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
    next();
  });
};

router.post("/", authenticateJWT, createOpenForm);
router.post("/get-forms", authenticateJWT, getAllOpenForms);

// DIRECT SUBMISSIONS ROUTE
router.get("/submissions", authenticateJWT, getFormSubmissions);

router.put("/:id", authenticateJWT, updateOpenForm);

// PUBLIC ROUTES
router.post("/verify-user", verifyOpenFormUser);
router.get("/:slug", getOpenForm);
router.post("/:slug/submit", handleOpenFormFiles, submitOpenForm);

// FORM SUBMISSION ROUTES
router.get("/:formId/submissions", authenticateJWT, getFormSubmissions);
router.delete("/:formId", authenticateJWT, deleteOpenForm);

router.get("/submission/:id", authenticateJWT, getSubmissionDetails);
router.put(
  "/submission/:submissionId/edit",
  authenticateJWT,
  updateFormSubmissionResponse,
);

export default router;
