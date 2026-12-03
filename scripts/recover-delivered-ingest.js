"use strict";

// Explicit OS-authorised operator action; never authenticates as a scientist.
const os = require("os");
const { MongoClient } = require("mongodb");
const { loadDotenv } = require("../lib/utils/loadDotenv");
const { resolveMongoUri } = require("../lib/utils/validateEnv");
const { recoverDeliveredIngest } = require("../lib/recover-delivered-ingest");

async function main() {
  if (os.userInfo().username !== "tsldata")
    throw Error("Run as the tsldata service account");
  const args = process.argv.slice(2);
  const value = (flag) => {
    const i = args.indexOf(flag);
    return i < 0 ? undefined : args[i + 1];
  };
  const allowed = new Set([
    "--run",
    "--job",
    "--drop-upload",
    "--backup-directory",
    "--execute",
  ]);
  for (let i = 0; i < args.length; i++) {
    if (!allowed.has(args[i])) throw Error("Unknown recovery argument");
    if (args[i] !== "--execute") i++;
  }
  const runId = value("--run"),
    jobId = value("--job"),
    drop = value("--drop-upload");
  if (!runId || !jobId || !/^[a-f0-9]{32}$/.test(drop || ""))
    throw Error("Specify --run, --job and exact --drop-upload");
  loadDotenv();
  const client = new MongoClient(resolveMongoUri(), {
    useUnifiedTopology: true,
    serverSelectionTimeoutMS: 5000,
    maxPoolSize: 1,
  });
  try {
    await client.connect();
    const result = await recoverDeliveredIngest({
      db: client.db(),
      runId,
      jobId,
      droppedUploadIds: [drop],
      correction: { additionalFiles: [], replaceAdditionalFiles: true },
      operator: os.userInfo().username,
      backupDirectory: value("--backup-directory"),
      datastoreRoot: process.env.DATASTORE_ROOT,
      execute: args.includes("--execute"),
    });
    console.log(JSON.stringify(result));
  } finally {
    await client.close();
  }
}
if (require.main === module)
  main().catch((error) => {
    // Do not print driver configuration, credentials, or a connection string.
    console.error(
      "Recovery failed:",
      error.name,
      error.message.replace(/mongodb(?:\+srv)?:\/\/[^\s]+/g, "[redacted]")
    );
    process.exitCode = 1;
  });
module.exports = { main };
