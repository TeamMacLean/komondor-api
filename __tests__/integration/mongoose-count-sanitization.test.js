const mongo = require('./support/mongo');
const { configureEnv, restoreEnv } = require('./support/env');

let environment;
let Subject;

beforeAll(async () => {
  const uri = new URL(process.env.MONGODB_URI || 'mongodb://invalid/invalid');
  if (
    uri.protocol !== 'mongodb:' ||
    !['localhost', '127.0.0.1'].includes(uri.hostname) ||
    uri.username ||
    uri.password ||
    !/^(komondor-ci|komondor-integration-test)$/.test(uri.pathname.slice(1))
  ) {
    throw new Error('Count sanitisation tests require a loopback scratch database.');
  }
  environment = await configureEnv('mongoose-count-sanitization');
  await mongo.connect();
  Subject = mongo.mongoose.model(
    'CountSanitizationFixture',
    new mongo.mongoose.Schema({ owner: { type: String, required: true } })
  );
});

afterAll(async () => {
  await mongo.disconnect();
  await restoreEnv(environment);
});

beforeEach(async () => {
  await mongo.resetCollections();
  await Subject.create([{ owner: 'alice' }, { owner: 'bob' }]);
});

test('countDocuments applies sanitizeFilter to operator objects without rejecting scalar values', async () => {
  // A real model query and real MongoDB: an unsanitised operator broadens the
  // count, whereas a scalar owner still selects exactly one fixture record.
  expect(await Subject.countDocuments({ owner: { $ne: null } })
    .setOptions({ sanitizeFilter: false })).toBe(2);
  expect(await Subject.countDocuments({ owner: 'alice' })
    .setOptions({ sanitizeFilter: true })).toBe(1);

  // GHSA-pcrw-h46h-c93h: older releases ignore this option on countDocuments
  // and return 2. The fixed query wraps the injected object in $eq and the
  // String schema refuses it, so the broad count never reaches the server.
  await expect(Subject.countDocuments({ owner: { $ne: null } })
    .setOptions({ sanitizeFilter: true }))
    .rejects.toMatchObject({ name: 'CastError', path: 'owner' });
});
