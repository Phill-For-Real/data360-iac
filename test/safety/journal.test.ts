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
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'chai';
import { OperationJournal, JournalClient, RecoveryRequiredError } from '../../src/state/journal.js';
import { FakeConnectRestClient } from '../../src/connect-rest/client.js';
import { emptyState } from '../../src/state/types.js';
import { DataLakeObjectAdapter } from '../../src/adapters/data-lake-object.js';
describe('durable mutation journal', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'data360-journal-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const state = (): ReturnType<typeof emptyState> =>
    emptyState({ orgId: 'test-org', instanceUrl: '', targetOrgAlias: 'test', dataSpace: 'default' }, 'test-lineage');
  for (const mismatch of ['lineage', 'org', 'dataSpace'] as const) {
    it(`explains a ${mismatch} mismatch and preserves the journal without dispatching`, async () => {
      const file = join(dir, 'journal.json');
      const original = new OperationJournal(file, state());
      await original.prepare(
        { key: 'Connection.test', type: 'Connection', intent: {}, planId: 'p', operation: 'create' },
        { method: 'POST', path: '/ssot/connections' }
      );
      const before = await readFile(file, 'utf8');
      const current = state();
      if (mismatch === 'lineage') current.lineage = 'new-lineage';
      else if (mismatch === 'org') current.orgFingerprint.orgId = 'other-org';
      else current.orgFingerprint.dataSpace = 'other-space';
      const remote = new FakeConnectRestClient();
      const client = new JournalClient(remote, new OperationJournal(file, current), {
        key: 'Connection.next',
        type: 'Connection',
        intent: {},
        planId: 'p',
        operation: 'create',
      });
      let failure: Error | undefined;
      try {
        await client.request({ method: 'POST', path: '/ssot/connections' });
      } catch (error) {
        failure = error as Error;
      }
      expect(failure?.message).to.include(file);
      if (mismatch === 'lineage') {
        expect(failure?.message).to.include('recorded lineage test-lineage, current lineage new-lineage');
        expect(failure?.message).to.include('restore the matching state');
        expect(failure?.message).to.include('data360 operations --reconcile');
      } else {
        expect(failure?.message).to.include('scope mismatch');
        expect(failure?.message).to.include(mismatch === 'org' ? 'other-org' : 'other-space');
      }
      expect(remote.calls).to.have.length(0);
      expect(await readFile(file, 'utf8')).to.equal(before);
    });
  }
  it('does not replay a committed write whose response was lost, including after restart', async () => {
    const remote = new FakeConnectRestClient();
    let committed = false;
    remote.on('POST', '/ssot/identity-resolutions', () => {
      committed = true;
      throw new Error('fetch failed');
    });
    const journal = new OperationJournal(join(dir, 'journal.json'), state());
    const client = new JournalClient(remote, journal, {
      key: 'IdentityResolutionRuleset.test',
      type: 'IdentityResolutionRuleset',
      intent: { label: 'test' },
      planId: 'p',
      operation: 'create',
    });
    try {
      await client.request({ method: 'POST', path: '/ssot/identity-resolutions', body: { label: 'test' } });
    } catch {
      /* expected */
    }
    expect(committed).to.equal(true);
    expect((await journal.pending())[0].phase).to.equal('uncertain');
    const restarted = new OperationJournal(join(dir, 'journal.json'), state());
    try {
      await restarted.assertReady();
      expect.fail('must pause');
    } catch (e) {
      expect((e as Error).message).to.include('recovery');
    }
    expect(remote.calls.filter((r) => r.method === 'POST')).to.have.length(1);
  });
  it('persists dispatch before transport and never stores the request body or raw error', async () => {
    const remote = new FakeConnectRestClient();
    const journal = new OperationJournal(join(dir, 'journal.json'), state());
    remote.on('PUT', '/ssot/connections/test', async () => {
      expect((await journal.pending())[0].phase).to.equal('dispatching');
      throw new Error('resolved-private-value');
    });
    const client = new JournalClient(remote, journal, {
      key: 'Connection.test',
      type: 'Connection',
      intent: { credentials: { $secret: { source: 'env', key: 'INPUT' } } },
      planId: 'p',
      operation: 'update',
      remoteId: 'test',
    });
    try {
      await client.request({
        method: 'PUT',
        path: '/ssot/connections/test',
        body: { credentials: 'resolved-private-value' },
      });
    } catch {
      /* expected */
    }
    const contents = await readFile(join(dir, 'journal.json'), 'utf8');
    expect(contents).not.to.include('resolved-private-value');
    expect(contents).to.include('INPUT');
  });
  it('sends no write when intent persistence fails', async () => {
    const remote = new FakeConnectRestClient();
    const journal = new OperationJournal('/dev/null/journal.json', state());
    const client = new JournalClient(remote, journal, {
      key: 'Connection.test',
      type: 'Connection',
      intent: {},
      planId: 'p',
      operation: 'create',
    });
    try {
      await client.request({ method: 'POST', path: '/ssot/connections', body: {} });
    } catch {
      /* expected */
    }
    expect(remote.calls).to.have.length(0);
  });

  it('recognizes an SDK DLO dependency rejection and safely retries after its reference clears', async () => {
    const remote = new FakeConnectRestClient();
    let deletes = 0;
    remote.on('DELETE', '/ssot/data-lake-objects/dlo-1', () => {
      if (++deletes === 1)
        throw Object.assign(
          new Error('Data Lake Object dlo-1 is referenced elsewhere in Salesforce. Remove the usage and try again.'),
          { name: 'DEPENDENCY_EXISTS' }
        );
      return {};
    });
    const journal = new OperationJournal(join(dir, 'journal.json'), state());
    const client = new JournalClient(remote, journal, {
      key: 'DataLakeObject.test',
      type: 'DataLakeObject',
      intent: {},
      planId: 'test',
      operation: 'delete',
      remoteId: 'dlo-1',
    });
    await new DataLakeObjectAdapter().delete({ client, journaled: true }, 'dlo-1');
    expect(deletes).to.equal(2);
    expect((await journal.read()).map((record) => record.phase)).to.deep.equal(['rejected', 'confirmed']);
  });

  it('does not replay an ambiguous 500 even when it contains the DLO dependency code', async () => {
    const remote = new FakeConnectRestClient();
    remote.on('DELETE', '/ssot/data-lake-objects/dlo-1', () => {
      throw Object.assign(
        new Error('Data Lake Object dlo-1 is referenced elsewhere in Salesforce. Remove the usage and try again.'),
        { name: 'DEPENDENCY_EXISTS', statusCode: 500 }
      );
    });
    const journal = new OperationJournal(join(dir, 'journal.json'), state());
    const client = new JournalClient(remote, journal, {
      key: 'DataLakeObject.test',
      type: 'DataLakeObject',
      intent: {},
      planId: 'test',
      operation: 'delete',
      remoteId: 'dlo-1',
    });
    let failure: unknown;
    try {
      await new DataLakeObjectAdapter().delete({ client, journaled: true }, 'dlo-1');
    } catch (error) {
      failure = error;
    }
    expect(failure).to.be.instanceOf(RecoveryRequiredError);
    expect(remote.calls).to.have.length(1);
    expect((await journal.pending())[0].phase).to.equal('uncertain');
  });
  for (const format of ['structured', 'envelope', 'unknown'] as const) {
    it(`retains safe ${format} failure metadata without storing provider details`, async () => {
      const remote = new FakeConnectRestClient();
      const journal = new OperationJournal(join(dir, 'journal.json'), state());
      remote.on('DELETE', '/ssot/activation-targets/test', () => {
        if (format === 'envelope')
          throw new Error('Message: DEPENDENCY_EXISTS\nHTTP response code: 400\nprivate-provider-details');
        throw Object.assign(new Error('private-provider-details'), {
          errorCode: format === 'structured' ? 'DEPENDENCY_EXISTS' : 'private-provider-details',
          statusCode: 400,
        });
      });
      const client = new JournalClient(remote, journal, {
        key: 'ActivationTarget.test',
        type: 'ActivationTarget',
        intent: {},
        planId: 'p',
        operation: 'delete',
        remoteId: 'test',
      });
      let failure: RecoveryRequiredError | undefined;
      try {
        await client.request({ method: 'DELETE', path: '/ssot/activation-targets/test' });
      } catch (error) {
        failure = error as RecoveryRequiredError;
      }
      expect(failure).to.be.instanceOf(RecoveryRequiredError);
      expect((await journal.pending())[0].failure).to.deep.equal({
        code: format === 'unknown' ? 'UNKNOWN_ERROR' : 'DEPENDENCY_EXISTS',
        statusCode: 400,
      });
      expect((await journal.pending())[0].phase).to.equal('uncertain');
      expect(await readFile(join(dir, 'journal.json'), 'utf8')).not.to.include('private-provider-details');
      expect(remote.calls).to.have.length(1);
    });
  }
  it('pauses later queued mutations as soon as an earlier result becomes uncertain', async () => {
    const remote = new FakeConnectRestClient();
    remote.on('POST', '/ssot/connections', () => {
      throw new Error('fetch failed');
    });
    const journal = new OperationJournal(join(dir, 'journal.json'), state());
    const first = new JournalClient(remote, journal, {
      key: 'Connection.first',
      type: 'Connection',
      intent: {},
      planId: 'p',
      operation: 'create',
    });
    try {
      await first.request({ method: 'POST', path: '/ssot/connections', body: {} });
    } catch {
      /* expected */
    }
    const second = new JournalClient(remote, journal, {
      key: 'Connection.second',
      type: 'Connection',
      intent: {},
      planId: 'p',
      operation: 'create',
    });
    try {
      await second.request({ method: 'POST', path: '/ssot/connections', body: {} });
    } catch {
      /* blocked */
    }
    expect(remote.calls).to.have.length(1);
  });
});
