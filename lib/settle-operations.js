"use strict";

// Shared ordering survives nested draining: an early inner error must not
// become secondary merely because its slow siblings delay its propagation.
let failureSequence = 0;
async function settleOperations(operations) {
  const failures = [];
  const settled = await Promise.allSettled(
    operations.map((operation, index) =>
      Promise.resolve()
        .then(operation)
        .catch((error) => {
          failures.push({
            error,
            index,
            order: error?.ingestFailureOrder ?? ++failureSequence,
          });
          throw error;
        })
    )
  );
  if (failures.length) {
    failures.sort((a, b) => a.order - b.order);
    const first = failures[0].error;
    const primary = new Error(first?.message || String(first), {
      cause: first,
    });
    primary.code = first?.code;
    primary.retryable = first?.retryable;
    primary.runStatusError = first?.runStatusError;
    primary.ingestFailureOrder = failures[0].order;
    primary.ingestFailures = failures.flatMap(
      ({ error, index }) =>
        error?.ingestFailures || [
          {
            operation: index,
            message: error?.message || String(error),
            code: error?.code,
          },
        ]
    );
    throw primary;
  }
  return settled.map((result) => result.value);
}

module.exports = { settleOperations };
