import multer from "multer";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import sharp from "sharp";

const uploadsDir = path.join(process.cwd(), "uploads");
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: async function (req, file, cb) {
    try {
      const now = new Date();
      const day = String(now.getDate()).padStart(2, "0");
      const month = String(now.getMonth() + 1).padStart(2, "0");
      const year = now.getFullYear();

      const dateFolder = `${day}_${month}_${year}`;
      let taskId = req.body?.title || req.params?.slug || "task";

      const folderName = `${dateFolder}_${taskId}`;
      const finalPath = path.join(uploadsDir, folderName);

      req.uploadFolder = folderName;

      if (!fs.existsSync(finalPath)) {
        fs.mkdirSync(finalPath, { recursive: true });
      }

      cb(null, finalPath);
    } catch (err) {
      cb(err);
    }
  },
  filename: function (req, file, cb) {
    try {
      const ext = path.extname(file.originalname);
      const encryptedName = crypto.randomBytes(16).toString("hex");
      const finalName = `${encryptedName}${ext}`;
      cb(null, finalName);
    } catch (err) {
      cb(err);
    }
  },
});

const upload = multer({ storage });

// ✅ NEW: Open Form Upload Middleware (Strict 1MB limit per file)
export const openFormUpload = multer({
  storage,
  limits: {
    fileSize: 1 * 1024 * 1024, // 1 MB limit
  },
}).any();

// ✅ NEW: Compress uploaded image on server & return relative DB path
// ✅ FIXED: Return relative path WITHOUT leading '/' so /tasks/download finds it properly
export const compressAndGetRelativePath = async (file) => {
  const fullPath = file.path;
  const ext = path.extname(file.filename).toLowerCase();
  const imageExts = [".jpg", ".jpeg", ".png", ".webp", ".tiff", ".gif", ".bmp",".svg",".pdf"];

  if (imageExts.includes(ext)) {
    const compressedFilename = `${path.basename(file.filename, ext)}_opt.webp`;
    const compressedFullPath = path.join(file.destination, compressedFilename);

    await sharp(fullPath)
      .resize({ width: 1600, withoutEnlargement: true })
      .webp({ quality: 75 })
      .toFile(compressedFullPath);

    // Delete original uncompressed file
    if (fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
    }

    const relFolder = path
      .relative(uploadsDir, file.destination)
      .replace(/\\/g, "/");
    return `uploads/${relFolder}/${compressedFilename}`;
  }

  // Non-image files (PDF, Docs, etc.)
  const relPath = path.relative(process.cwd(), fullPath).replace(/\\/g, "/");
  return relPath;
};

export default upload;
