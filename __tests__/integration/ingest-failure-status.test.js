const mongo = require("./support/mongo");
const { configureEnv, restoreEnv } = require("./support/env");
const Run = require("../../models/Run");
const { enqueueRunIngest, claimNextJob, failJob, IngestJob } = require("../../lib/ingest-queue");

let environment;

beforeAll(async () => {
  const uri = new URL(process.env.MONGODB_URI || "mongodb://invalid/invalid");
  if (uri.protocol !== "mongodb:" ||
      !["localhost", "127.0.0.1"].includes(uri.hostname) ||
      uri.username || uri.password ||
      !/^(komondor-ci|komondor-integration-test)$/.test(uri.pathname.slice(1))) {
    throw new Error("Ingest failure tests require a loopback scratch database");
  }
  environment = await configureEnv("ingest-failure-status");
  await mongo.connect();
});

afterAll(async () => {
  await mongo.disconnect();
  await restoreEnv(environment);
});

beforeEach(async () => {
  await mongo.resetCollections();
});

afterEach(() => jest.restoreAllMocks());

async function fixture(legacy = false) {
  const runId = new mongo.mongoose.Types.ObjectId();
  const record = legacy ? { _id: runId } : {
    _id: runId, status: "processing", statusError: null,
    md5VerificationStatus: "pending", updatedAt: new Date("2026-12-03T00:00:00Z"),
  };
  // Raw insertion intentionally covers historical records without defaults.
  await Run.collection.insertOne(record);
  await enqueueRunIngest({ runId, payload: { rawFiles: [], additionalFiles: [] } });
  return claimNextJob({ workerId: "worker-a" });
}

test.each([false, true])("owned failure updates an unchanged Run (legacy=%s)", async legacy => {
  const job = await fixture(legacy);
  const error = Object.assign(new Error("Attachment already used"), { code: "UPLOAD_ALREADY_CONSUMED" });
  await failJob(job._id, error, { retry: false, workerId: job.workerId });
  expect(await Run.collection.findOne({ _id: job.runId })).toMatchObject({
    status: "error", statusError: error.message,
  });
  const savedJob = await IngestJob.findById(job._id).lean();
  expect(savedJob.status).toBe("failed");
  expect(savedJob.lastErrors[0]).toMatchObject({ message: error.message, code: error.code });
});

test.each(["pending", "processing", "complete"])(
  "a %s successor wins the race with the old failure mirror", async status => {
    const job = await fixture();
    const originalUpdate = IngestJob.updateOne;
    jest.spyOn(IngestJob, "updateOne").mockImplementationOnce(async function (filter, update) {
      const result = await originalUpdate.call(this, filter, update);
      // Interleave after the job write succeeds, before failJob mirrors the
      // error. The real MongoDB conditional update must reject the stale view.
      await Run.collection.updateOne({ _id: job.runId }, { $set: {
        status, updatedAt: new Date("2026-12-03T00:00:01Z"),
      } });
      return result;
    });
    await failJob(job._id, new Error("old attempt"), { retry: false, workerId: job.workerId });
    expect(await Run.collection.findOne({ _id: job.runId })).toMatchObject({
      status, statusError: null, updatedAt: new Date("2026-12-03T00:00:01Z"),
    });
  },
);

test("a replaced worker cannot record a job or Run failure", async () => {
  const job = await fixture();
  await IngestJob.updateOne({ _id: job._id }, { $set: { workerId: "worker-b" } });
  const before = await Run.collection.findOne({ _id: job.runId });
  await failJob(job._id, new Error("late failure"), { retry: false, workerId: job.workerId });
  expect(await Run.collection.findOne({ _id: job.runId })).toEqual(before);
  expect((await IngestJob.findById(job._id).lean()).workerId).toBe("worker-b");
});
