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
import { DestroyExecutor } from '../../src/execution/destroy-executor.js';
import { StateStore } from '../../src/state/store.js';
import { StatePaths } from '../../src/state/paths.js';
import { DependencyGraph } from '../../src/graph/dependency-graph.js';
import { FakeConnectRestClient } from '../../src/connect-rest/client.js';

describe('Deletion polling deadlines', () => {
  let directory: string;
  const fingerprint = {
    orgId: 'org',
    instanceUrl: 'https://example.invalid',
    targetOrgAlias: 'org',
    dataSpace: 'default',
  };
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'deletion-poll-'));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  for (const outcome of ['eventual', 'stuck', 'ambiguous', 'explicit-timeout'] as const) {
    it(`waits only as long as the observed deletion and configured deadline allow: ${outcome}`, async () => {
      const store = new StateStore(new StatePaths(directory, 'org', 'default'));
      let state = await store.init(fingerprint);
      state.resources = [
        { kind: 'resource', type: 'IdentityResolutionRuleset', name: 'ruleset', id: 'ruleset-1', dependencies: [] },
        { kind: 'resource', type: 'Connection', name: 'connection', id: 'connection-1', dependencies: [] },
      ];
      state = await store.write(state);
      const graph = DependencyGraph.build({
        useCase: 'test',
        dataSpace: 'default',
        blocks: [{ type: 'IdentityResolutionRuleset', name: 'ruleset', properties: {} }],
      });
      const client = new FakeConnectRestClient();
      let elapsed = 0;
      const updates: number[] = [];
      client.on('DELETE', '/ssot/identity-resolutions/ruleset-1', () => ({}));
      client.on('GET', '/ssot/identity-resolutions/ruleset-1', async () => {
        if (outcome === 'eventual' && elapsed >= 90_000)
          throw Object.assign(new Error('Identity Resolution not found: ruleset-1'), { name: 'ITEM_NOT_FOUND' });
        if (outcome === 'eventual' && elapsed === 32_000)
          expect((await store.read(fingerprint)).resources).to.have.length(2);
        return {
          id: 'ruleset-1',
          rulesetStatus: outcome === 'ambiguous' ? 'ACTIVE' : elapsed >= 45_000 ? 'DELETING_OFFCORE' : 'DELETING',
        };
      });
      client.on('DELETE', '/ssot/connections/connection-1', () => {
        expect(outcome).to.equal('eventual');
        expect(elapsed).to.be.at.least(90_000);
        return {};
      });
      const result = await new DestroyExecutor({
        graph,
        state,
        store,
        ctx: { client },
        protectedKeys: new Set(),
        deletionPolling: {
          now: () => elapsed,
          sleep: async (ms) => {
            elapsed += ms;
          },
          ...(outcome === 'explicit-timeout' ? { timeoutMs: 5_000 } : {}),
        },
        onProgress: (event) => {
          if (event.type === 'resource-delete-wait') updates.push(event.elapsedMs);
        },
      }).run();
      expect(
        client.calls.filter((call) => call.method === 'DELETE' && call.path.includes('identity-resolutions'))
      ).to.have.length(1);
      if (outcome === 'eventual') {
        expect(result.failure).to.be.undefined;
        expect(result.destroyed).to.deep.equal(['IdentityResolutionRuleset.ruleset', 'Connection.connection']);
        expect((await store.read(fingerprint)).resources).to.have.length(0);
        expect(elapsed).to.equal(90_000);
        expect(updates.some((ms) => ms >= 30_000)).to.equal(true);
      } else {
        expect(result.failure?.error.name).to.equal(
          outcome === 'ambiguous' ? 'UNCERTAIN_DELETE' : 'DELETE_IN_PROGRESS'
        );
        expect((await store.read(fingerprint)).resources).to.have.length(2);
        expect(
          client.calls.filter((call) => call.method === 'DELETE' && call.path.includes('connections'))
        ).to.have.length(0);
        expect(elapsed).to.equal(outcome === 'stuck' ? 600_000 : outcome === 'explicit-timeout' ? 5_000 : 28_000);
      }
    });
  }
});
