"use strict";

const File = require("../models/File");
const Read = require("../models/Read");
const AdditionalFile = require("../models/AdditionalFile");
const quota = require("./upload-quota");
const { uploadPath } = require("./utils/uploadPath");

// This is validation, not a reservation: the move boundary repeats it. Own
// delivered attachments have already been filtered by pendingAdditionalFiles.
async function preflightAdditionalFiles(files, username, runId) {
  for (const file of files || []) {
    if ((file.uploadMethod || "local-filesystem") !== "local-filesystem")
      continue;
    const id = file.uploadName;
    if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) {
      throw new Error("Additional file has an invalid uploadName");
    }
    const existing = await File.find({ uploadName: id }).select("_id");
    if (existing.length) {
      const ids = existing.map((item) => item._id);
      const attachmentFilter = { file: { $in: ids } };
      if (runId) attachmentFilter.run = { $ne: runId };
      const otherAttachment = await AdditionalFile.findOne(attachmentFilter);
      const read = await Read.findOne({ file: { $in: ids } });
      if (otherAttachment || read) {
        const error = new Error(
          `Additional upload ${id} was already consumed by another record; select a fresh upload or explicitly remove the optional attachment`
        );
        error.code = "UPLOAD_ALREADY_CONSUMED";
        error.retryable = false;
        throw error;
      }
    }
    const owner = await quota.getRecordedOwner(uploadPath(), id);
    if (!quota.isUploadOwner(owner, username)) {
      throw new Error(
        `Additional upload ${id} does not belong to the submitting user`
      );
    }
    await quota.assertUploadComplete(uploadPath(), id);
  }
}

module.exports = { preflightAdditionalFiles };
