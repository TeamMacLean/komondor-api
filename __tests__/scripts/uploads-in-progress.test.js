const fs = require("fs");
const os = require("os");
const _path = require("path");

const {
  findUploadsInProgress,
  parseMinutes,
} = require("../../scripts/uploads-in-progress");

const MINUTE = 60 * 1000;

describe("findUploadsInProgress", () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(_path.join(os.tmpdir(), "uploads-in-progress-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const writeUpload = (id, { size, bytes, owner, minutesAgo }) => {
    const blob = _path.join(dir, id);
    fs.writeFileSync(blob, Buffer.alloc(bytes));
    fs.writeFileSync(
      _path.join(dir, `${id}.json`),
      JSON.stringify({
        id,
        size,
        metadata: { owner, filename: `${id}.fq.gz` },
      }),
    );
    const when = new Date(Date.now() - minutesAgo * MINUTE);
    fs.utimesSync(blob, when, when);
  };

  test("lists an unfinished upload written to recently", async () => {
    const id = "a".repeat(32);
    writeUpload(id, { size: 100, bytes: 40, owner: "amir", minutesAgo: 1 });

    const found = await findUploadsInProgress({
      directory: dir,
      activeWithinMs: 10 * MINUTE,
    });

    expect(found).toEqual([
      expect.objectContaining({
        id,
        owner: "amir",
        fileName: `${id}.fq.gz`,
        size: 100,
        bytesOnDisk: 40,
      }),
    ]);
  });

  test("ignores finished, stale and claimed uploads", async () => {
    writeUpload("b".repeat(32), {
      size: 10,
      bytes: 10,
      owner: "amir",
      minutesAgo: 1,
    });
    writeUpload("c".repeat(32), {
      size: 100,
      bytes: 5,
      owner: "amir",
      minutesAgo: 60,
    });
    // Claimed: the blob moved into a project, only the sidecar is left.
    fs.writeFileSync(
      _path.join(dir, `${"d".repeat(32)}.json`),
      JSON.stringify({ size: 100, metadata: { owner: "amir" } }),
    );
    fs.writeFileSync(_path.join(dir, "not-an-upload.txt"), "x");

    const found = await findUploadsInProgress({
      directory: dir,
      activeWithinMs: 10 * MINUTE,
    });

    expect(found).toEqual([]);
  });

  test("throws when the directory cannot be read", async () => {
    await expect(
      findUploadsInProgress({
        directory: _path.join(dir, "missing"),
        activeWithinMs: MINUTE,
      }),
    ).rejects.toThrow();
  });
});

describe("parseMinutes", () => {
  test("defaults to 10 and accepts --minutes", () => {
    expect(parseMinutes([])).toBe(10);
    expect(parseMinutes(["--minutes", "30"])).toBe(30);
    expect(parseMinutes(["--minutes", "nope"])).toBe(10);
  });
});
