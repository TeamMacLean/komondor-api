"use strict";

const IngestJob = require("../models/IngestJob");

// Recovery policy is server-owned job metadata, never accepted from payload.
// Keeping it on the durable job covers verification resumed by cron/restart.
// Normal reingest explicitly removes this scope before starting a new cycle.
async function sendIngestNotification(runId, kind, send) {
  const job = await IngestJob.findOne({
    idempotencyKey: `run-ingest:${String(runId)}`,
  });
  const recovery = job?.recovery;
  if (
    recovery?.suppressNotifications === true &&
    recovery.id &&
    recovery.requestedBy === "tsldata" &&
    String(job.runId) === String(runId)
  ) {
    console.log(
      `[Ingest Recovery] Suppressed ${kind} for run ${runId} (recovery ${recovery.id})`
    );
    return { suppressed: true };
  }
  // A lookup failure rejects before send; callers log it rather than guessing
  // that mail is allowed. Unmarked jobs preserve normal notification behavior.
  return send();
}

module.exports = { sendIngestNotification };
