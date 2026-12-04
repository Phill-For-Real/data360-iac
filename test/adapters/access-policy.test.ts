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
import { expect } from 'chai';
import { AccessPolicyAdapter } from '../../src/adapters/access-policy.js';
import { FakeConnectRestClient } from '../../src/connect-rest/client.js';

describe('AccessPolicyAdapter', () => {
  it('creates a policy and uses the client-supplied name as both id and apiName', async () => {
    const client = new FakeConnectRestClient();
    const adapter = new AccessPolicyAdapter();
    client.on('POST', '/ssot/data-governance/access-policies', (req) => ({
      ...(req.body as Record<string, unknown>),
      id: '0hpxx0000000001AAA',
      builderCompatible: true,
    }));

    const result = await adapter.create(
      { client },
      { name: 'RestrictSensitiveFields', label: 'Restrict Sensitive Fields', description: 'Masks sensitive fields.' }
    );

    expect(result?.id).to.equal('RestrictSensitiveFields');
    expect(result?.apiName).to.equal('RestrictSensitiveFields');
  });

  it('updates label/description via PATCH to the real member path', async () => {
    const client = new FakeConnectRestClient();
    const adapter = new AccessPolicyAdapter();
    client.on('PATCH', '/ssot/data-governance/access-policies/RestrictSensitiveFields', (req) => ({
      name: 'RestrictSensitiveFields',
      ...(req.body as Record<string, unknown>),
    }));

    await adapter.update({ client }, 'RestrictSensitiveFields', { label: 'Regional Masking Updated' });

    expect(client.calls[0]).to.deep.equal({
      method: 'PATCH',
      path: '/ssot/data-governance/access-policies/RestrictSensitiveFields',
      body: { label: 'Regional Masking Updated' },
    });
  });

  it('classifies name as replace and label/description as update', () => {
    const adapter = new AccessPolicyAdapter();
    expect(adapter.fieldClassification.name).to.equal('replace');
    expect(adapter.fieldClassification.label).to.equal('update');
    expect(adapter.fieldClassification.description).to.equal('update');
  });

  for (const mode of [
    'present',
    'deleting',
    'http-404',
    'absent',
    'collection-present',
    'incomplete',
    'paginated',
    'permission',
    'wrong-code',
  ]) {
    it(`confirms policy deletion from authoritative evidence: ${mode}`, async () => {
      const client = new FakeConnectRestClient();
      client.on('GET', '/ssot/data-governance/access-policies/policy', () => {
        if (mode === 'present' || mode === 'deleting')
          return { name: 'policy', status: mode === 'deleting' ? 'DELETING' : 'ACTIVE' };
        throw Object.assign(new Error('Provider member absence without HTTP status'), {
          errorCode: mode === 'wrong-code' ? 'UNKNOWN_ERROR' : 'RESOURCE_NOT_FOUND',
          ...(mode === 'http-404' ? { statusCode: 404 } : {}),
          ...(mode === 'permission' ? { statusCode: 403 } : {}),
        });
      });
      client.on('GET', '/ssot/data-governance/access-policies', () => ({
        records: mode === 'collection-present' ? [{ name: 'policy' }] : mode === 'paginated' ? [{ name: 'other' }] : [],
        totalSize: mode === 'incomplete' || mode === 'collection-present' ? 1 : mode === 'paginated' ? 2 : 0,
        ...(mode === 'paginated' ? { nextPageUrl: '/ssot/data-governance/access-policies?offset=1' } : {}),
      }));
      client.on('GET', '/ssot/data-governance/access-policies?offset=1', () => ({
        records: [{ name: 'another' }],
        totalSize: 2,
      }));
      const observation = await new AccessPolicyAdapter().observeDeletion({ client }, 'policy');
      expect(observation.outcome).to.equal(
        ['absent', 'http-404', 'paginated'].includes(mode)
          ? 'absent'
          : mode === 'deleting'
          ? 'deleting'
          : ['present', 'collection-present'].includes(mode)
          ? 'present'
          : 'unknown'
      );
      expect(client.calls.every((request) => request.method === 'GET')).to.equal(true);
      if (mode === 'permission' || mode === 'wrong-code') expect(client.calls).to.have.length(1);
    });
  }
});
