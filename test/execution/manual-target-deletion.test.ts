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
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'chai';
import { DestroyExecutor, ManualDeletionRequest } from '../../src/execution/destroy-executor.js';
import { StateStore } from '../../src/state/store.js';
import { StatePaths } from '../../src/state/paths.js';
import { journalFor } from '../../src/state/journal.js';
import { DependencyGraph } from '../../src/graph/dependency-graph.js';
import { FakeConnectRestClient } from '../../src/connect-rest/client.js';

describe('Manual activation target deletion', () => {
  let directory: string;
  const fingerprint = {
    orgId: 'org',
    instanceUrl: 'https://example.my.salesforce.com',
    targetOrgAlias: 'org',
    dataSpace: 'default',
  };
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'manual-target-'));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  async function setup(pending = false) {
    const store = new StateStore(new StatePaths(directory, 'org', 'default'));
    let state = await store.init(fingerprint);
    state.resources = [
      {
        kind: 'resource',
        type: 'ActivationTarget',
        name: 'target',
        id: 'target-1',
        dependencies: [],
        ...(pending ? { deletionPending: 'dispatching' as const } : {}),
      },
      { kind: 'resource', type: 'Connection', name: 'connection', id: 'connection-1', dependencies: [] },
    ];
    state = await store.write(state);
    const live = { present: true };
    const client = new FakeConnectRestClient();
    client.on('GET', '/ssot/activation-targets/target-1', () => {
      if (!live.present)
        throw Object.assign(new Error('Activation target not found for Id: target-1'), { name: 'ITEM_NOT_FOUND' });
      return { id: 'target-1', status: 'ACTIVE' };
    });
    client.on('DELETE', '/ssot/connections/connection-1', () => ({}));
    const graph = DependencyGraph.build({
      useCase: 'test',
      dataSpace: 'default',
      blocks: [{ type: 'ActivationTarget', name: 'target', properties: {} }],
    });
    return {
      store,
      state,
      live,
      client,
      options: {
        graph,
        store,
        state,
        ctx: { client },
        protectedKeys: new Set<string>(),
        deletionPolling: { attempts: 1 },
      },
    };
  }

  it('pauses without deleting anything, then clears state and continues after confirmed manual deletion', async () => {
    const fixture = await setup();
    let announce!: (request: ManualDeletionRequest) => void;
    let confirm!: (answer: boolean) => void;
    const requested = new Promise<ManualDeletionRequest>((resolve) => {
      announce = resolve;
    });
    const confirmation = new Promise<boolean>((resolve) => {
      confirm = resolve;
    });
    const running = new DestroyExecutor({
      ...fixture.options,
      onManualDelete: (request) => {
        announce(request);
        return confirmation;
      },
    }).run();
    const request = await requested;
    expect(request.url).to.equal('https://example.lightning.force.com/lightning/r/ActivationTarget/target-1/view');
    const paused = await fixture.store.read(fingerprint);
    expect(paused.resources).to.have.length(2);
    expect(paused.resources[0].deletionPending).to.equal('dispatching');
    expect(fixture.client.calls.every((call) => call.method === 'GET')).to.equal(true);
    fixture.live.present = false;
    confirm(true);
    const result = await running;
    expect(result.failure).to.be.undefined;
    expect(result.destroyed).to.deep.equal(['ActivationTarget.target', 'Connection.connection']);
    expect((await fixture.store.read(fingerprint)).resources).to.have.length(0);
    expect(fixture.client.calls.filter((call) => call.method === 'DELETE').map((call) => call.path)).to.deep.equal([
      '/ssot/connections/connection-1',
    ]);
  });

  it('keeps state and stops when the user declines confirmation', async () => {
    const fixture = await setup();
    const result = await new DestroyExecutor({ ...fixture.options, onManualDelete: async () => false }).run();
    expect(result.failure?.error.name).to.equal('MANUAL_DELETE_REQUIRED');
    expect(result.failure?.error.message).to.include('/lightning/r/ActivationTarget/target-1/view');
    expect((await fixture.store.read(fingerprint)).resources).to.have.length(2);
    expect(fixture.client.calls.every((call) => call.method === 'GET')).to.equal(true);
  });

  it('asks again if confirmation arrives before the target was actually deleted', async () => {
    const fixture = await setup();
    const attempts: number[] = [];
    const result = await new DestroyExecutor({
      ...fixture.options,
      onManualDelete: async (request) => {
        attempts.push(request.attempt);
        expect((await fixture.store.read(fingerprint)).resources).to.have.length(2);
        if (request.attempt === 2) fixture.live.present = false;
        return true;
      },
    }).run();
    expect(attempts).to.deep.equal([1, 2]);
    expect(result.failure).to.be.undefined;
  });

  it('resumes an earlier failed API deletion manually without replaying its DELETE', async () => {
    const fixture = await setup(true);
    const journal = journalFor(fixture.store.paths, fixture.state);
    const record = await journal.prepare(
      {
        key: 'ActivationTarget.target',
        type: 'ActivationTarget',
        intent: {},
        operation: 'delete',
        planId: 'test',
        remoteId: 'target-1',
      },
      { method: 'DELETE', path: '/ssot/activation-targets/target-1' }
    );
    await journal.phase(record.operationId, 'uncertain');
    const result = await new DestroyExecutor({
      ...fixture.options,
      onManualDelete: async () => {
        fixture.live.present = false;
        return true;
      },
    }).run();
    expect(result.failure).to.be.undefined;
    expect(await journal.pending()).to.have.length(0);
    expect(fixture.client.calls.filter((call) => call.method === 'DELETE').map((call) => call.path)).to.deep.equal([
      '/ssot/connections/connection-1',
    ]);
  });

  it('skips the prompt when the target is already absent', async () => {
    const fixture = await setup(true);
    fixture.live.present = false;
    let prompts = 0;
    const result = await new DestroyExecutor({
      ...fixture.options,
      onManualDelete: async () => {
        prompts++;
        return false;
      },
    }).run();
    expect(prompts).to.equal(0);
    expect(result.failure).to.be.undefined;
  });

  it('keeps reconcile-only read-only and never prompts', async () => {
    const fixture = await setup(true);
    let prompts = 0;
    const result = await new DestroyExecutor({
      ...fixture.options,
      reconcileOnly: true,
      onManualDelete: async () => {
        prompts++;
        return true;
      },
    }).run();
    expect(prompts).to.equal(0);
    expect(result.failure).to.exist;
    expect(fixture.client.calls.every((call) => call.method === 'GET')).to.equal(true);
  });
});
