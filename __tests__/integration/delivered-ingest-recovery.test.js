const fs = require("fs"),
  path = require("path"),
  crypto = require("crypto");
const { configureEnv, restoreEnv } = require("./support/env");
const {
  mongoose,
  connect,
  resetCollections,
  disconnect,
} = require("./support/mongo");
const { makeRunChain, writeStagedUpload } = require("./support/fixtures");
jest.mock("../../lib/utils/sendOverseerEmail", () => jest.fn());
jest.mock("../../lib/utils/sendEmail", () => ({
  sendMd5VerificationEmail: jest.fn(),
}));
const sendOverseerEmail = require("../../lib/utils/sendOverseerEmail");
const { sendMd5VerificationEmail } = require("../../lib/utils/sendEmail");
const {
  recoverDeliveredIngest,
} = require("../../lib/recover-delivered-ingest");
let env;
beforeAll(async () => {
  env = await configureEnv("delivered-recovery");
  await connect();
});
afterAll(async () => {
  await disconnect();
  await restoreEnv(env);
});
beforeEach(async () => {
  await resetCollections();
  jest.clearAllMocks();
});
async function fixture() {
  const Library = require("../../models/options/LibraryType");
  await Library.create({
    value: "Recovery paired",
    paired: true,
    indexed: false,
  });
  const { run } = await makeRunChain({
    run: { libraryType: "Recovery paired" },
  });
  const rawFiles = [];
  for (let i = 0; i < 4; i++) {
    const name = `reads_${i}.fq.gz`,
      size = 200 + i;
    const uploadName = await writeStagedUpload({
      directory: env.uploadDirectory,
      declaredSize: size,
      originalName: name,
    });
    rawFiles.push({
      name,
      uploadName,
      md5: crypto
        .createHash("md5")
        .update(Buffer.alloc(size, "x"))
        .digest("hex"),
      paired: true,
      sibling: `reads_${i ^ 1}.fq.gz`,
    });
  }
  const payload = {
    rawFiles,
    additionalFiles: [{ name: "MD5.txt", uploadName: "a".repeat(32) }],
    rawFilesUploadInfo: { method: "local-filesystem" },
    username: "it-owner",
  };
  const { processReadFiles } = require("../../lib/file-utils");
  await processReadFiles(
    rawFiles,
    run._id,
    run.path,
    payload.rawFilesUploadInfo,
    payload.username
  );
  const Run = require("../../models/Run"),
    Read = require("../../models/Read");
  await Run.updateOne(
    { _id: run._id },
    {
      $set: {
        status: "error",
        md5VerificationStatus: "failed",
        md5VerificationAttempts: 0,
      },
    }
  );
  const reads = await Read.find({ run: run._id }).populate("file");
  for (const read of reads) {
    const p = path.join(env.datastoreRoot, read.file.path);
    fs.utimesSync(p, new Date(0), new Date(Date.now() - 120000));
  }
  const { enqueueRunIngest, IngestJob } = require("../../lib/ingest-queue");
  const job = await enqueueRunIngest({ runId: run._id, payload });
  await IngestJob.updateOne(
    { _id: job._id },
    {
      $set: {
        status: "failed",
        attempts: 3,
        workerId: null,
        leaseExpiresAt: null,
      },
    }
  );
  const backupDirectory = fs.mkdtempSync(path.join(env.base, "backup-"));
  const options = {
    db: mongoose.connection.db,
    runId: String(run._id),
    jobId: String(job._id),
    correction: { additionalFiles: [], replaceAdditionalFiles: true },
    droppedUploadIds: ["a".repeat(32)],
    operator: "tsldata",
    backupDirectory,
    datastoreRoot: env.datastoreRoot,
  };
  return { options, reads, payload };
}
test("dry-run changes nothing; authorised recovery reuses four delivered files, pairs and really hashes without mail", async () => {
  const { options, reads, payload } = await fixture();
  const { IngestJob, startIngestWorker } = require("../../lib/ingest-queue");
  const Read = require("../../models/Read"),
    Run = require("../../models/Run"),
    File = require("../../models/File");
  const stats = reads.map((r) =>
    fs.statSync(path.join(env.datastoreRoot, r.file.path), { bigint: true })
  );
  const filesBefore = await File.find().lean();
  const jobBefore = await IngestJob.findById(options.jobId).lean();
  expect(await recoverDeliveredIngest(options)).toMatchObject({
    dryRun: true,
    deliveredReads: 4,
    transfers: 0,
  });
  expect(await IngestJob.findById(options.jobId).lean()).toEqual(jobBefore);
  const move = jest.spyOn(File.prototype, "moveToFolderAndSave");
  const result = await recoverDeliveredIngest({ ...options, execute: true });
  const BSON = require("bson");
  const backup = new BSON().deserialize(fs.readFileSync(result.backupPath));
  expect(backup.job.payload).toEqual(payload);
  expect(backup.reads).toHaveLength(4);
  const worker = startIngestWorker({ intervalMs: 20, leaseMs: 1000 });
  try {
    const deadline = Date.now() + 8000;
    let job;
    do {
      await new Promise((r) => setTimeout(r, 30));
      job = await IngestJob.findById(options.jobId);
    } while (job.status !== "done" && Date.now() < deadline);
    expect(job.status).toBe("done");
    expect(job.attempts).toBe(1);
    expect(job.payload.additionalFiles).toEqual([]);
    expect(move).not.toHaveBeenCalled();
  } finally {
    await worker.stop();
    move.mockRestore();
  }
  const run = await Run.findById(options.runId);
  expect(run.status).toBe("complete");
  expect(run.md5VerificationStatus).toBe("complete");
  expect(run.md5VerificationAttempts).toBe(1);
  expect(run.md5VerificationResult).toMatchObject({
    verified: 4,
    mismatches: 0,
    errors: 0,
    skipped: 0,
    disabled: false,
  });
  const after = await Read.find({ run: options.runId }).populate("file");
  expect(after).toHaveLength(4);
  for (const read of after) {
    expect(read.destinationMd5).toBe(read.MD5);
    expect(read.MD5LastChecked).toBeInstanceOf(Date);
    const mate = after.find((r) => String(r._id) === String(read.sibling));
    expect(String(mate.sibling)).toBe(String(read._id));
    const beforeIndex = reads.findIndex(
      (r) => String(r._id) === String(read._id)
    );
    const stat = fs.statSync(path.join(env.datastoreRoot, read.file.path), {
      bigint: true,
    });
    for (const k of ["size", "ino", "mtimeNs", "ctimeNs"])
      expect(stat[k]).toBe(stats[beforeIndex][k]);
  }
  expect(await File.find().lean()).toEqual(filesBefore);
  expect(sendOverseerEmail).not.toHaveBeenCalled();
  expect(sendMd5VerificationEmail).not.toHaveBeenCalled();
  await expect(
    recoverDeliveredIngest({ ...options, execute: true })
  ).rejects.toThrow(/not an idle/);
});
test("rejects wrong operator, missing explicit replacement, wrong attachment and non-private backup", async () => {
  const { options } = await fixture();
  await expect(
    recoverDeliveredIngest({ ...options, operator: "scientist" })
  ).rejects.toThrow(/service account/);
  await expect(
    recoverDeliveredIngest({ ...options, correction: { additionalFiles: [] } })
  ).rejects.toThrow(/replaceAdditionalFiles/);
  await expect(
    recoverDeliveredIngest({ ...options, droppedUploadIds: ["b".repeat(32)] })
  ).rejects.toThrow(/explicitly named/);
  fs.chmodSync(options.backupDirectory, 0o755);
  await expect(
    recoverDeliveredIngest({ ...options, execute: true })
  ).rejects.toThrow(/private/);
  const job = await mongoose.connection.db
    .collection("ingestjobs")
    .findOne({ _id: new mongoose.Types.ObjectId(options.jobId) });
  expect(job.status).toBe("failed");
});
test("a concurrent run change leaves a durable unclaimable preparation hold, not a runnable half-recovery", async () => {
  const { options } = await fixture();
  const db = options.db;
  const wrapper = {
    collection: (name) => {
      const collection = db.collection(name);
      if (name !== "runs") return collection;
      return {
        findOne: collection.findOne.bind(collection),
        updateOne: async () => ({ matchedCount: 0 }),
      };
    },
  };
  await expect(
    recoverDeliveredIngest({ ...options, db: wrapper, execute: true })
  ).rejects.toThrow(/held job requires operator review/);
  const { claimNextJob, IngestJob } = require("../../lib/ingest-queue");
  expect(await claimNextJob({ workerId: "test-worker" })).toBeNull();
  const job = await IngestJob.findById(options.jobId);
  expect(job.recovery.suppressNotifications).toBe(true);
  expect(job.payload.additionalFiles).toHaveLength(1);
});
