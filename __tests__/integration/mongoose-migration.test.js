const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const mongo = require('./support/mongo');
const { configureEnv, restoreEnv } = require('./support/env');
const { makeRunChain, makeGroup } = require('./support/fixtures');

let environment;
let previousFullAccess;

function ids(documents) {
  return documents.map((document) => String(document._id)).sort();
}

beforeAll(async () => {
  const uri = new URL(process.env.MONGODB_URI || 'mongodb://invalid/invalid');
  if (
    uri.protocol !== 'mongodb:' ||
    !['localhost', '127.0.0.1'].includes(uri.hostname) ||
    uri.username ||
    uri.password ||
    !/^(komondor-ci|komondor-integration-test)$/.test(uri.pathname.slice(1))
  ) {
    throw new Error('Mongoose migration tests require a loopback scratch database.');
  }
  previousFullAccess = process.env.FULL_RECORDS_ACCESS_USERS;
  environment = await configureEnv('mongoose-migration');
  await mongo.connect();
});

afterAll(async () => {
  await mongo.disconnect();
  await restoreEnv(environment);
  if (previousFullAccess === undefined) {
    delete process.env.FULL_RECORDS_ACCESS_USERS;
  } else {
    process.env.FULL_RECORDS_ACCESS_USERS = previousFullAccess;
  }
});

beforeEach(async () => {
  await mongo.resetCollections();
  process.env.FULL_RECORDS_ACCESS_USERS = JSON.stringify(['migration-reader']);
});

test('real visibility queries preserve each role and exclude soft-deleted groups', async () => {
  const Group = require('../../models/Group');
  const { visibleGroupIds } = require('../../lib/utils/fullAccessUsers');
  const { loadHiddenSiteIds } = require('../../lib/site-visibility');
  const first = await makeRunChain();
  const second = await makeRunChain();
  const retired = await makeGroup({ deleted: true });
  const hidden = await loadHiddenSiteIds();
  const roles = [
    [{ username: 'migration-admin', isAdmin: true }, [first, second]],
    [{ username: 'migration-member', groups: [String(first.group._id)] }, [first]],
    [{ username: 'migration-reader', groups: [] }, [first, second]],
    [{ username: 'migration-outsider', groups: [] }, []],
    [{ username: 'migration-retired', groups: [String(retired._id)] }, []],
  ];

  for (const [user, chains] of roles) {
    const groups = await visibleGroupIds(user);
    expect(groups.map(String).sort()).toEqual(ids(chains.map((chain) => chain.group)));
    for (const name of ['Project', 'Sample', 'Run', 'NewsItem']) {
      const Model = require(`../../models/${name}`);
      const actual = await Model.iCanSee(user, groups, hidden).select('_id group').lean();
      if (name === 'NewsItem') {
        // Each real Project/Sample/Run save creates one news item.
        expect(actual).toHaveLength(chains.length * 3);
        expect([...new Set(actual.map((record) => String(record.group)))].sort())
          .toEqual(ids(chains.map((chain) => chain.group)));
      } else {
        expect(ids(actual)).toEqual(ids(chains.map((chain) => chain[name.toLowerCase()])));
      }
    }
  }

  const administrator = roles[0][0];
  expect(ids(await Group.GroupsIAmIn(administrator))).not.toContain(String(retired._id));
  expect(ids(await Group.GroupsIAmIn(administrator, { includeDeleted: true })))
    .toContain(String(retired._id));
});

test('real save hooks and document population preserve paths and move only fixture bytes', async () => {
  const File = require('../../models/File');
  const Read = require('../../models/Read');
  const AdditionalFile = require('../../models/AdditionalFile');
  const chain = await makeRunChain();

  for (const parent of [chain.project, chain.sample, chain.run]) {
    expect(await parent.getRelativePath()).toBe(parent.path.replace(/^\//, ''));
    expect((await fs.stat(path.join(environment.datastoreRoot, parent.path))).isDirectory()).toBe(true);
  }

  const cases = [
    [Read, 'run', chain.run, 'raw', 'read.fq.gz'],
    [AdditionalFile, 'run', chain.run, 'additional', 'run-notes.txt'],
    [AdditionalFile, 'sample', chain.sample, 'additional', 'sample-notes.txt'],
    [AdditionalFile, 'project', chain.project, 'additional', 'project-notes.txt'],
  ];
  for (const [Model, parentKey, parent, subdirectory, name] of cases) {
    const uploadName = crypto.randomBytes(16).toString('hex');
    const source = path.join(environment.uploadDirectory, uploadName);
    const contents = Buffer.from(`Synthetic migration fixture: ${name}\n`);
    await fs.writeFile(source, contents);
    const file = await File.create({
      name,
      originalName: name,
      type: 'application/octet-stream',
      uploadName,
      path: source,
      uploadMethod: 'local-filesystem',
    });
    const record = await Model.create({ [parentKey]: parent._id, file: file._id });
    const stored = await Model.findById(record._id).populate('file');
    const relative = path.join(parent.path.replace(/^\//, ''), subdirectory, name);
    expect(stored.file.path).toBe(relative);
    expect(await fs.readFile(path.join(environment.datastoreRoot, relative))).toEqual(contents);
    await expect(fs.stat(source)).rejects.toHaveProperty('code', 'ENOENT');
  }
});

test('write results and unknown filter paths preserve application semantics', async () => {
  const Project = require('../../models/Project');
  const Run = require('../../models/Run');
  const NewsItem = require('../../models/NewsItem');
  const { project, run, group } = await makeRunChain();

  // Mongoose 6 defaults to stripping unknown paths; that would broaden this query.
  expect(await Project.find({ _id: project._id, migrationAbsentField: 'missing' })).toEqual([]);

  const changed = await Run.updateOne({ _id: run._id }, { $set: { status: 'processing' } });
  expect(changed.matchedCount === undefined ? changed.n : changed.matchedCount).toBe(1);
  expect(changed.modifiedCount === undefined ? changed.nModified : changed.modifiedCount).toBe(1);
  const many = await Run.updateMany({ group: group._id }, { $set: { status: 'complete' } });
  expect(many.modifiedCount === undefined ? many.nModified : many.modifiedCount).toBe(1);
  const returned = await Run.findOneAndUpdate(
    { _id: run._id },
    { $set: { status: 'processing' } },
    { new: true }
  );
  expect(returned.status).toBe('processing');
  expect((await Run.findById(run._id)).status).toBe('processing');

  const news = await NewsItem.findOne({ typeId: String(run._id) });
  expect((await NewsItem.deleteOne({ _id: news._id })).deletedCount).toBe(1);
  expect(await NewsItem.findById(news._id)).toBeNull();

  const originalPath = project.path;
  project.shortDesc = 'Updated fixture description';
  await project.save();
  expect((await Project.findById(project._id)).path).toBe(originalPath);
});
