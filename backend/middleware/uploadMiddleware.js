// middleware/uploadMiddleware.js
//
// Single in-memory spreadsheet upload (.xlsx or .csv) for import endpoints. The file never
// touches the disk; its contents are checked again (format signature, structure) by the importer.

import multer from "multer";
import path from "node:path";
import { MAX_IMPORT_FILE_BYTES, SUPPORTED_IMPORT_EXTENSIONS } from "../services/itemImportExportService.js";

const invalidType = (message) => Object.assign(new Error(message), { code: "INVALID_FILE_TYPE" });

const excelUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMPORT_FILE_BYTES, files: 1, fields: 10, parts: 12, fieldSize: 1024 },
  fileFilter(req, file, cb) {
    const extension = path.extname(file.originalname || "").toLowerCase();
    if (extension === ".xls") {
      return cb(invalidType("Old Excel 97-2003 (.xls) files are not supported. Save the file as 'Excel Workbook (.xlsx)' or 'CSV UTF-8 (Comma delimited)' and upload it again."));
    }
    if (!SUPPORTED_IMPORT_EXTENSIONS.includes(extension)) {
      return cb(invalidType("Only Excel (.xlsx) and CSV (.csv) files are supported"));
    }
    cb(null, true);
  },
});

/** Accepts one .xlsx or .csv file in the multipart field `fieldName` and answers upload errors in JSON. */
export function uploadExcelFile(fieldName = "file") {
  const handler = excelUpload.single(fieldName);
  return (req, res, next) => {
    handler(req, res, (err) => {
      if (!err) return next();
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({ success: false, error: `The file is larger than ${MAX_IMPORT_FILE_BYTES / 1024 / 1024} MB` });
      }
      if (err.code === "LIMIT_UNEXPECTED_FILE" || err.code === "LIMIT_FILE_COUNT") {
        return res.status(400).json({ success: false, error: `Upload exactly one file, in the form field '${fieldName}'` });
      }
      if (err.code === "INVALID_FILE_TYPE") return res.status(400).json({ success: false, error: err.message });
      if (err instanceof multer.MulterError) return res.status(400).json({ success: false, error: `Upload failed: ${err.message}` });
      return next(err);
    });
  };
}
