jest.mock("../../models/File", () => ({ find: jest.fn() }));
jest.mock("../../models/Read", () => ({ findOne: jest.fn() }));
jest.mock("../../models/AdditionalFile", () => ({ findOne: jest.fn() }));
jest.mock("../../lib/upload-quota", () => ({
  getRecordedOwner: jest.fn(),
  isUploadOwner: jest.fn(),
  assertUploadComplete: jest.fn(),
}));
const File = require("../../models/File"),
  Read = require("../../models/Read"),
  AdditionalFile = require("../../models/AdditionalFile");
const quota = require("../../lib/upload-quota");
const { preflightAdditionalFiles } = require("../../lib/attachment-preflight");
const file = { name: "MD5.txt", uploadName: "a".repeat(32) };
beforeEach(() => {
  jest.clearAllMocks();
  File.find.mockReturnValue({ select: jest.fn().mockResolvedValue([]) });
  Read.findOne.mockResolvedValue(null);
  AdditionalFile.findOne.mockResolvedValue(null);
  quota.getRecordedOwner.mockResolvedValue("alice");
  quota.isUploadOwner.mockReturnValue(true);
  quota.assertUploadComplete.mockResolvedValue(undefined);
});
test("requires a valid, complete upload belonging to its submitter", async () => {
  await preflightAdditionalFiles([file], "alice", "run");
  expect(quota.isUploadOwner).toHaveBeenCalledWith("alice", "alice");
  expect(quota.assertUploadComplete).toHaveBeenCalled();
  quota.isUploadOwner.mockReturnValue(false);
  await expect(preflightAdditionalFiles([file], "bob", "run")).rejects.toThrow(
    /does not belong/
  );
  await expect(
    preflightAdditionalFiles([{ uploadName: "../bad" }], "alice", "run")
  ).rejects.toThrow(/invalid uploadName/);
  quota.isUploadOwner.mockReturnValue(true);
  quota.assertUploadComplete.mockRejectedValue(Error("incomplete"));
  await expect(
    preflightAdditionalFiles([file], "alice", "run")
  ).rejects.toThrow("incomplete");
});
test.each(["attachment", "read"])(
  "rejects a reference consumed by another %s even if staging still exists",
  async (kind) => {
    File.find.mockReturnValue({
      select: jest.fn().mockResolvedValue([{ _id: "file" }]),
    });
    (kind === "read" ? Read : AdditionalFile).findOne.mockResolvedValue({
      _id: "other",
    });
    await expect(
      preflightAdditionalFiles([file], "alice", "run")
    ).rejects.toMatchObject({
      code: "UPLOAD_ALREADY_CONSUMED",
      retryable: false,
    });
    expect(quota.assertUploadComplete).not.toHaveBeenCalled();
  }
);
test("does not mistake the same run's own row for another consumer", async () => {
  File.find.mockReturnValue({
    select: jest.fn().mockResolvedValue([{ _id: "file" }]),
  });
  await preflightAdditionalFiles([file], "alice", "run");
  expect(AdditionalFile.findOne).toHaveBeenCalledWith({
    file: { $in: ["file"] },
    run: { $ne: "run" },
  });
});
