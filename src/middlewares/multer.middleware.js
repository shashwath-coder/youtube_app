import multer from "multer";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const upload_directory = path.join(os.tmpdir(), "videotube-uploads");
fs.mkdirSync(upload_directory, { recursive: true });

const storage = multer.diskStorage({
    destination(req, file, callback) {
        callback(null, upload_directory);
    },
    filename(req, file, callback) {
        const extension = path.extname(path.basename(file.originalname));
        callback(null, `${randomUUID()}${extension}`);
    }
});

export const upload = multer({
    storage,
    limits: { fileSize: 200 * 1024 * 1024 } // 200 MB
});