"use strict";

// Operator service, deliberately model-free: no hooks, indexes, worker, mail
// or transfer code runs here. The existing worker does all actual recovery.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const BSON = require("bson");
const { resolvePhysicalFile } = require("./physical-file-path");
const { assertProjectAcceptsHpcWrites } = require("./storage-state");
const {
  validateIngestFilesPayload,
  validateRawFilesForLibraryType,
} = require("./ingest-payload-validation");

async function recoverDeliveredIngest({
  db,
  runId,
  jobId,
  correction,
  droppedUploadIds,
  operator,
  backupDirectory,
  datastoreRoot,
  execute = false,
}) {
  if (operator !== "tsldata")
    throw Error("Recovery requires the tsldata service account");
  if (!/^[a-f0-9]{24}$/.test(runId) || !/^[a-f0-9]{24}$/.test(jobId))
    throw Error("Exact run and job IDs are required");
  if (
    correction?.replaceAdditionalFiles !== true ||
    !Array.isArray(correction.additionalFiles) ||
    correction.additionalFiles.length
  ) {
    throw Error(
      "Recovery requires additionalFiles: [] and replaceAdditionalFiles: true"
    );
  }
  if (process.env.SKIP_MD5_VERIFICATION === "true")
    throw Error("Recovery requires actual destination verification");
  if (
    !Array.isArray(droppedUploadIds) ||
    droppedUploadIds.some((id) => !/^[a-f0-9]{32}$/.test(id))
  )
    throw Error("Explicit stale upload IDs are required");
  const runs = db.collection("runs"),
    jobs = db.collection("ingestjobs");
  const run = await runs.findOne({ _id: new ObjectId(runId) });
  const job = await jobs.findOne({
    _id: new ObjectId(jobId),
    runId: new ObjectId(runId),
    idempotencyKey: `run-ingest:${runId}`,
  });
  if (
    !run ||
    !job ||
    run.status !== "error" ||
    job.status !== "failed" ||
    job.workerId ||
    job.leaseExpiresAt ||
    run.md5VerificationStatus === "in_progress" ||
    run.md5VerificationAttempts > 0 ||
    run.md5VerificationCompletedAt
  ) {
    throw Error("Run/job is not an idle, failed ingest");
  }
  const sample = await db.collection("samples").findOne({ _id: run.sample });
  const project =
    sample &&
    (await db.collection("projects").findOne({ _id: sample.project }));
  if (!project) throw Error("Missing parent project");
  assertProjectAcceptsHpcWrites(project);
  const original = job.payload || {};
  const attachments = original.additionalFiles || [];
  if (
    !attachments.length ||
    attachments.some(
      (f) =>
        f.name !== "MD5.txt" ||
        (f.uploadMethod || "local-filesystem") !== "local-filesystem"
    ) ||
    JSON.stringify(attachments.map((f) => f.uploadName).sort()) !==
      JSON.stringify([...droppedUploadIds].sort())
  ) {
    throw Error(
      "Only the explicitly named stale optional MD5.txt references may be removed"
    );
  }
  if (await db.collection("additionalfiles").countDocuments({ run: run._id }))
    throw Error(
      "Run already has delivered attachments; refusing to remove them"
    );
  const payload = { ...original, additionalFiles: [] };
  const libraryType = await db
    .collection("librarytypes")
    .findOne({ value: run.libraryType });
  const errors = [
    ...validateIngestFilesPayload(payload),
    ...validateRawFilesForLibraryType(payload.rawFiles, libraryType),
  ];
  if (!libraryType || errors.length)
    throw Error(`Invalid stored payload: ${errors.join("; ")}`);
  const reads = await db.collection("reads").find({ run: run._id }).toArray();
  if (!payload.rawFiles?.length || reads.length !== payload.rawFiles.length)
    throw Error("Read count differs from the original payload");
  const files = await db
    .collection("files")
    .find({ _id: { $in: reads.map((read) => read.file) } })
    .toArray();
  const names = new Set();
  const snapshots = [];
  for (const read of reads) {
    const file = files.find((f) => String(f._id) === String(read.file));
    const expected =
      file && payload.rawFiles.find((f) => f.name === file.originalName);
    if (
      !expected ||
      file.uploadName !== expected.uploadName ||
      read.destinationMd5 ||
      names.has(file.originalName) ||
      !/^[a-f0-9]{32}$/i.test(expected.md5 || "") ||
      read.MD5?.toLowerCase() !== expected.md5.toLowerCase()
    )
      throw Error("Read identity/checksum differs from the original payload");
    names.add(file.originalName);
    const absolute = await resolvePhysicalFile(
      datastoreRoot,
      project.path,
      file.path
    );
    const stat = fs.statSync(absolute, { bigint: true });
    if (stat.size === 0n || Date.now() - Number(stat.mtimeMs) < 60000)
      throw Error("Delivered file is empty or not stable");
    snapshots.push({
      path: absolute,
      size: String(stat.size),
      inode: String(stat.ino),
      mtimeNs: String(stat.mtimeNs),
      ctimeNs: String(stat.ctimeNs),
    });
  }
  const summary = {
    runId,
    jobId,
    deliveredReads: reads.length,
    transfers: 0,
    correction,
    droppedUploadIds,
    suppressNotifications: true,
  };
  if (!execute) return { ...summary, dryRun: true };
  const directory = fs.lstatSync(backupDirectory);
  if (
    !directory.isDirectory() ||
    directory.isSymbolicLink() ||
    directory.mode & 0o077 ||
    directory.uid !== process.getuid()
  )
    throw Error("Backup directory must be private and owned by the operator");
  const id = crypto.randomBytes(16).toString("hex");
  const before = new BSON().serialize({
    run,
    job,
    reads,
    files,
    snapshots,
    operator,
    capturedAt: new Date(),
  });
  const backupPath = path.join(backupDirectory, `before-${runId}-${id}.bson`);
  const descriptor = fs.openSync(backupPath, "wx", 0o600);
  try {
    fs.writeFileSync(descriptor, before);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  const directoryDescriptor = fs.openSync(backupDirectory, "r");
  try {
    fs.fsyncSync(directoryDescriptor);
  } finally {
    fs.closeSync(directoryDescriptor);
  }
  const recovery = {
    id,
    requestedBy: operator,
    requestedAt: new Date(),
    suppressNotifications: true,
    droppedUploadIds,
    backupPath,
    beforeSha256: crypto.createHash("sha256").update(before).digest("hex"),
  };
  // Reserve the existing job with a non-expiring preparation hold. A crash
  // here remains visibly pending, never eligible to run with half-prepared state.
  const held = await jobs.updateOne(
    {
      _id: job._id,
      status: "failed",
      workerId: null,
      leaseExpiresAt: null,
      updatedAt: job.updatedAt,
      payload: original,
    },
    {
      $set: {
        status: "pending",
        leaseExpiresAt: new Date("9999-01-01T00:00:00Z"),
        recovery,
        updatedAt: new Date(),
      },
    }
  );
  if (held.matchedCount !== 1)
    throw Error("Job changed during recovery preparation");
  let runPrepared = false;
  try {
    const prepared = await runs.updateOne(
      {
        _id: run._id,
        status: run.status,
        md5VerificationStatus: run.md5VerificationStatus,
        md5VerificationAttempts: run.md5VerificationAttempts ?? null,
        updatedAt: run.updatedAt,
      },
      {
        $set: {
          status: "pending",
          statusError: null,
          md5VerificationStatus: "pending",
          updatedAt: new Date(),
        },
      }
    );
    if (prepared.matchedCount !== 1)
      throw Error(
        "Run changed during recovery preparation; held job requires operator review"
      );
    runPrepared = true;
    const queued = await jobs.updateOne(
      {
        _id: job._id,
        status: "pending",
        "recovery.id": id,
        leaseExpiresAt: new Date("9999-01-01T00:00:00Z"),
      },
      {
        $set: {
          payload,
          attempts: 0,
          lastError: null,
          lastErrors: [],
          workerId: null,
          workerHost: null,
          leaseExpiresAt: null,
          requestId: `recovery:${id}`,
          updatedAt: new Date(),
        },
      }
    );
    if (queued.matchedCount !== 1)
      throw Error("Held job changed before release; stop and inspect");
  } catch (error) {
    // Never guess or restore over concurrent writes. The durable hold and
    // private snapshot are the rollback point for an interrupted preparation.
    error.message += `; recovery ${id}, runPrepared=${runPrepared}, backup=${backupPath}`;
    throw error;
  }
  return { ...summary, dryRun: false, recoveryId: id, backupPath };
}
module.exports = { recoverDeliveredIngest };
