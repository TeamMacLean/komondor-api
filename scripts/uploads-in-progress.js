/**
 * Lists browser uploads that are still being written, so a restart can wait
 * for them.
 *
 *   node scripts/uploads-in-progress.js            # active in the last 10 min
 *   node scripts/uploads-in-progress.js --minutes 30
 *   node scripts/uploads-in-progress.js && pm2 restart komondor-api
 *
 * A restart no longer costs a user their upload: the web app retries for
 * about 8 minutes and tus resumes from the last byte. But a restart that
 * takes longer than that, or one in the middle of someone's 24-sample batch,
 * still fails files they then have to retry by hand. This answers "is anyone
 * uploading right now?" before you restart.
 *
 * Read-only, from the tus staging directory on disk (UPLOAD_DIRECTORY), not
 * from the running process, so it works whether or not the API is up. An
 * upload counts as in progress when it is unfinished and its file was written
 * to within the window.
 *
 * Exit 0: nothing in progress, safe to restart.
 * Exit 1: uploads in progress; each is listed.
 * Exit 2: could not read the staging directory.
 */

const fs = require("fs").promises;
const _path = require("path");

const { loadDotenv } = require("../lib/utils/loadDotenv");
const { uploadPath } = require("../lib/utils/uploadPath");
const { readUploadState } = require("../lib/upload-quota");

const UPLOAD_ID_PATTERN = /^[0-9a-f]{32}$/;
const DEFAULT_MINUTES = 10;

/**
 * Unfinished uploads written to within the window, most recent first.
 * @param {object} params - What to scan.
 * @param {string} params.directory - The tus staging directory.
 * @param {number} params.activeWithinMs - How recent a write counts as active.
 * @param {number} [params.now] - Current epoch ms; injectable for tests.
 * @returns {Promise<Array<{id: string, owner: string|null, fileName: string|null,
 *   size: number|null, bytesOnDisk: number, lastWriteMs: number}>>}
 * @throws {Error} If the directory cannot be read.
 */
const findUploadsInProgress = async ({
  directory,
  activeWithinMs,
  now = Date.now(),
}) => {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const ids = entries
    .filter((entry) => entry.isFile() && UPLOAD_ID_PATTERN.test(entry.name))
    .map((entry) => entry.name);

  const found = [];

  for (const id of ids) {
    let stats;
    try {
      stats = await fs.stat(_path.join(directory, id));
    } catch (err) {
      continue; // Claimed or swept between readdir and stat.
    }

    if (now - stats.mtimeMs > activeWithinMs) {
      continue;
    }

    const state = await readUploadState(directory, id);

    if (state && state.complete) {
      continue;
    }

    const metadata = (state && state.metadata) || {};

    found.push({
      id,
      owner: state ? state.owner : null,
      fileName: metadata.filename || metadata.name || null,
      size: state ? state.size : null,
      bytesOnDisk: stats.size,
      lastWriteMs: stats.mtimeMs,
    });
  }

  return found.sort((a, b) => b.lastWriteMs - a.lastWriteMs);
};

const GIB = 1024 * 1024 * 1024;

const describe = (upload, now) => {
  const done = (upload.bytesOnDisk / GIB).toFixed(1);
  const total = upload.size === null ? "?" : (upload.size / GIB).toFixed(1);
  const ago = Math.max(0, Math.round((now - upload.lastWriteMs) / 1000));
  return `  ${upload.owner || "(unknown owner)"}  ${
    upload.fileName || upload.id
  }  ${done}/${total} GiB  last write ${ago}s ago`;
};

const parseMinutes = (argv) => {
  const index = argv.indexOf("--minutes");
  if (index === -1) return DEFAULT_MINUTES;
  const value = Number(argv[index + 1]);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_MINUTES;
};

async function main() {
  loadDotenv();
  const directory = uploadPath();
  const minutes = parseMinutes(process.argv.slice(2));
  const now = Date.now();

  let uploads;
  try {
    uploads = await findUploadsInProgress({
      directory,
      activeWithinMs: minutes * 60 * 1000,
      now,
    });
  } catch (err) {
    console.error(`Could not read ${directory}: ${err.message}`);
    process.exit(2);
  }

  if (uploads.length === 0) {
    console.log(
      `No uploads written to in the last ${minutes} min. Safe to restart.`,
    );
    process.exit(0);
  }

  console.log(
    `${uploads.length} upload(s) written to in the last ${minutes} min:`,
  );
  uploads.forEach((upload) => console.log(describe(upload, now)));
  console.log(
    "\nA restart pauses these; the browser resumes them if the API is back within about 8 minutes.",
  );
  process.exit(1);
}

if (require.main === module) {
  main();
}

module.exports = { findUploadsInProgress, parseMinutes };
