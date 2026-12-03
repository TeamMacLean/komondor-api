jest.mock("../../models/IngestJob", () => ({ findOne: jest.fn() }));
const IngestJob = require("../../models/IngestJob");
const { sendIngestNotification } = require("../../lib/ingest-notifications");
const policy = {
  runId: "run",
  recovery: {
    id: "recovery",
    requestedBy: "tsldata",
    suppressNotifications: true,
  },
};
beforeEach(() => jest.clearAllMocks());
test.each(["overseer", "md5-failure", "deferred-md5-failure"])(
  "suppresses authorised recovery %s",
  async (kind) => {
    const send = jest.fn();
    IngestJob.findOne.mockResolvedValue(policy);
    expect(await sendIngestNotification("run", kind, send)).toEqual({
      suppressed: true,
    });
    expect(send).not.toHaveBeenCalled();
  }
);
test.each([
  null,
  { runId: "run", payload: { suppressNotifications: true } },
  { ...policy, runId: "other" },
  { ...policy, recovery: { ...policy.recovery, requestedBy: "scientist" } },
])("normal operations still notify", async (job) => {
  const send = jest.fn().mockResolvedValue("sent");
  IngestJob.findOne.mockResolvedValue(job);
  expect(await sendIngestNotification("run", "overseer", send)).toBe("sent");
  expect(send).toHaveBeenCalledTimes(1);
});
test("fails closed when the durable policy cannot be read", async () => {
  const send = jest.fn();
  IngestJob.findOne.mockRejectedValue(Error("database unavailable"));
  await expect(sendIngestNotification("run", "overseer", send)).rejects.toThrow(
    "database unavailable"
  );
  expect(send).not.toHaveBeenCalled();
});
