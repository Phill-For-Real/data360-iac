/*
 * Copyright 2025, Salesforce, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { join } from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { TestContext, MockTestOrgData } from '@salesforce/core/testSetup';
import { expect } from 'chai';
import { stubSfCommandUx } from '@salesforce/sf-plugins-core';
import Data360Init from '../../../src/commands/data360/init.js';
import Data360Destroy from '../../../src/commands/data360/destroy.js';
import { StatePaths } from '../../../src/state/paths.js';
import { StateStore } from '../../../src/state/store.js';

describe('data360 destroy', () => {
  const $$ = new TestContext();
  const testOrg = new MockTestOrgData();
  let dir: string;
  let originalCwd: string;

  beforeEach(async () => {
    stubSfCommandUx($$.SANDBOX);
    await $$.stubAuths(testOrg);
    $$.fakeConnectionRequest = async () => null;
    dir = await mkdtemp(join(tmpdir(), 'data360-destroy-cmd-'));
    originalCwd = process.cwd();
    process.chdir(dir);
    await Data360Init.run(['--target-org', testOrg.username]);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await rm(dir, { recursive: true, force: true });
    $$.restore();
  });

  async function targetFixture() {
    const fingerprint = {
      orgId: testOrg.orgId,
      instanceUrl: testOrg.instanceUrl,
      targetOrgAlias: testOrg.username,
      dataSpace: 'default',
    };
    const store = new StateStore(new StatePaths(dir, testOrg.username, 'default'));
    const state = await store.read(fingerprint);
    state.resources.push({
      kind: 'resource',
      type: 'ActivationTarget',
      name: 'target',
      id: 'target-1',
      dependencies: [],
    });
    await store.write(state);
    const manifestPath = join(dir, 'manifest.json');
    await writeFile(
      manifestPath,
      JSON.stringify({
        useCase: 'test',
        dataSpace: 'default',
        resources: [
          {
            type: 'ActivationTarget',
            name: 'target',
            properties: { name: 'target', platformType: 'DataCloud', connector: {} },
          },
        ],
      })
    );
    const live = { present: true };
    const writes: string[] = [];
    $$.fakeConnectionRequest = async (value) => {
      const request = value as { method?: string; url?: string };
      if (request.method !== 'GET') writes.push(String(request.url));
      if (String(request.url).includes('/activation-targets/target-1')) {
        if (!live.present)
          throw Object.assign(new Error('Activation target not found for Id: target-1'), { name: 'ITEM_NOT_FOUND' });
        return { id: 'target-1', status: 'ACTIVE' };
      }
      return null;
    };
    return { store, fingerprint, manifestPath, live, writes };
  }

  it('auto-approve still waits for manual target confirmation and clears state after absence', async () => {
    const fixture = await targetFixture();
    const prompt = $$.SANDBOX.stub(
      Data360Destroy.prototype as unknown as { confirmManualDeletion: () => Promise<boolean> },
      'confirmManualDeletion'
    ).callsFake(async () => {
      expect((await fixture.store.read(fixture.fingerprint)).resources).to.have.length(1);
      fixture.live.present = false;
      return true;
    });
    const result = await Data360Destroy.run([
      '-f',
      fixture.manifestPath,
      '--target-org',
      testOrg.username,
      '--auto-approve',
    ]);
    expect(prompt.calledOnce).to.equal(true);
    expect(result.destroyed).to.deep.equal(['ActivationTarget.target']);
    expect((await fixture.store.read(fixture.fingerprint)).resources).to.have.length(0);
    expect(fixture.writes).to.have.length(0);
  });

  it('JSON mode reports manual deletion without prompting or forgetting the target', async () => {
    const fixture = await targetFixture();
    const prompt = $$.SANDBOX.stub(
      Data360Destroy.prototype as unknown as { confirmManualDeletion: () => Promise<boolean> },
      'confirmManualDeletion'
    );
    let failure: Error | undefined;
    try {
      await Data360Destroy.run([
        '-f',
        fixture.manifestPath,
        '--target-org',
        testOrg.username,
        '--auto-approve',
        '--json',
      ]);
    } catch (error) {
      failure = error as Error;
    }
    expect(failure?.name).to.equal('MANUAL_DELETE_REQUIRED');
    expect(failure?.message).to.include('/lightning/r/ActivationTarget/target-1/view');
    expect(prompt.called).to.equal(false);
    expect((await fixture.store.read(fixture.fingerprint)).resources).to.have.length(1);
    expect(fixture.writes).to.have.length(0);
  });

  it('refuses to destroy a resource marked protect: true without an explicit override', async () => {
    const paths = new StatePaths(dir, testOrg.username, 'default');
    const store = new StateStore(paths);
    const state = await store.read({
      orgId: testOrg.orgId,
      instanceUrl: testOrg.instanceUrl,
      targetOrgAlias: testOrg.username,
      dataSpace: 'default',
    });
    state.resources.push({
      kind: 'resource',
      type: 'Segment',
      name: 'guarded',
      id: 'seg-1',
      dependencies: [],
    });
    await store.write(state);

    const manifestPath = join(dir, 'manifest.json');
    await writeFile(
      manifestPath,
      JSON.stringify({
        useCase: 'uc',
        dataSpace: 'default',
        resources: [{ kind: 'resource', type: 'Segment', name: 'guarded', properties: { protect: true } }],
      })
    );

    try {
      await Data360Destroy.run(['-f', manifestPath, '--target-org', testOrg.username, '--auto-approve']);
      expect.fail('expected destroy to throw');
    } catch (e) {
      expect((e as Error).message).to.include('protect');
    }
  });
});
