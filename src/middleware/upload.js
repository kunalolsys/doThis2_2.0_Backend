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

// ✅ Open Form Upload Middleware (1MB limit per file)
export const openFormUpload = multer({
  storage,
  limits: {
    fileSize: 1 * 1024 * 1024, // 1 MB limit
  },
}).any();

// ✅ Compress images with Sharp; save PDFs and other files directly
export const compressAndGetRelativePath = async (file) => {
  const fullPath = file.path;
  const ext = path.extname(file.filename).toLowerCase();
  const relFolder = path
    .relative(uploadsDir, file.destination)
    .replace(/\\/g, "/");

  // Only actual image formats (DO NOT put .pdf here or Sharp will crash)
  const imageExts = [".jpg", ".jpeg", ".png", ".webp", ".tiff", ".gif", ".bmp", ".svg"];

  if (imageExts.includes(ext)) {
    const compressedFilename = `${path.basename(file.filename, ext)}_opt.webp`;
    const compressedFullPath = path.join(file.destination, compressedFilename);

    await sharp(fullPath)
      .resize({ width: 1600, withoutEnlargement: true })
      .webp({ quality: 75 })
      .toFile(compressedFullPath);

    // Delete original uncompressed image
    if (fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
    }

    return `${relFolder}/${compressedFilename}`;
  }

  // PDF and other non-image files (already <= 1MB)
  return `${relFolder}/${file.filename}`;
};

export default upload;
