const { settleOperations } = require("../../lib/settle-operations");
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
const flush = () => new Promise(setImmediate);
test("drains synchronous setup failures and reports secondary errors", async () => {
  const slow = deferred();
  let finished = false;
  const work = settleOperations([
    () => slow.promise,
    () => {
      throw Object.assign(Error("attachment"), {
        code: "BAD_UPLOAD",
        retryable: false,
      });
    },
  ]);
  const outcome = work.catch((e) => {
    finished = true;
    return e;
  });
  await flush();
  expect(finished).toBe(false);
  slow.reject(Error("secondary raw failure"));
  const error = await outcome;
  expect(error).toMatchObject({
    message: "attachment",
    code: "BAD_UPLOAD",
    retryable: false,
  });
  expect(error.ingestFailures.map((e) => e.message)).toEqual([
    "attachment",
    "secondary raw failure",
  ]);
});
test("nested draining preserves the earliest error despite delayed propagation", async () => {
  const slow = deferred(),
    later = deferred();
  const result = settleOperations([
    () =>
      settleOperations([
        () => {
          throw Error("initiating raw error");
        },
        () => slow.promise,
      ]),
    () => later.promise,
  ]).catch((e) => e);
  await flush();
  later.reject(Error("later attachment error"));
  await flush();
  slow.resolve();
  const error = await result;
  expect(error.message).toBe("initiating raw error");
  expect(error.ingestFailures.map((e) => e.message)).toEqual([
    "initiating raw error",
    "later attachment error",
  ]);
});
test("returns ordered results and handles an empty group", async () => {
  expect(await settleOperations([() => 2, async () => 1])).toEqual([2, 1]);
  expect(await settleOperations([])).toEqual([]);
});
