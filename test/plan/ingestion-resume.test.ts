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
import { FakeConnectRestClient } from '../../src/connect-rest/client.js';
import { DependencyGraph } from '../../src/graph/dependency-graph.js';
import { LoadedManifest, ResourceBlock } from '../../src/manifest/types.js';
import { PlanEngine } from '../../src/plan/engine.js';
import { emptyState } from '../../src/state/types.js';

// Sanitized shapes from real member GETs after a partial Asset Maintenance apply.
// GET differs from create: wrapped standalone DLOs, generated names/labels,
// enum casing, suffixed standalone fields, and runtime transform schema versions.
function resumedIngestion(): {
  manifest: LoadedManifest;
  state: ReturnType<typeof emptyState>;
  client: FakeConnectRestClient;
  stream: Record<string, unknown>;
  dlo: Record<string, unknown>;
} {
  const manifest: LoadedManifest = {
    useCase: 'resume',
    dataSpace: 'default',
    blocks: [
      {
        type: 'Connection',
        name: 'vehicle',
        properties: { name: 'vehicle', label: 'Vehicle', connectorType: 'IngestApi' },
      },
      {
        type: 'DataStream',
        name: 'vehicle_stream',
        properties: {
          name: 'vehicle_stream',
          label: 'Vehicle Stream',
          connectionId: '${Connection.vehicle.id}',
          datastreamType: 'INGEST_API',
          dataAccessMode: 'Ingest',
          connectorInfo: {
            connectorType: 'IngestApi',
            connectorDetails: { name: '${Connection.vehicle.apiName}', events: ['vehicle_dlo'] },
          },
          dataLakeObjectInfo: {
            name: 'vehicle_dlo',
            label: 'Vehicle DLO',
            category: 'Other',
            dataspaceInfo: [{ name: 'default' }],
            dataLakeFieldInputRepresentations: [
              { name: 'vehicleId', label: 'Vehicle ID', dataType: 'Text', isPrimaryKey: true },
              { name: 'lastServiceDate', label: 'Last Service Date', dataType: 'DateTime', isPrimaryKey: false },
            ],
          },
          mappings: [],
          refreshConfig: { refreshMode: 'UPSERT' },
        },
      },
      {
        type: 'DataLakeObject',
        name: 'enrichment',
        properties: {
          name: 'enrichment',
          label: 'Enrichment',
          category: 'Other',
          dataspaceInfo: [{ name: 'default' }],
          dataLakeFieldInputRepresentations: [
            { name: 'vehicleId', label: 'Vehicle ID', dataType: 'Text', isPrimaryKey: true },
            { name: 'lastServiceDate', label: 'Last Service Date', dataType: 'DateTime', isPrimaryKey: false },
          ],
        },
      },
      {
        type: 'DataTransform',
        name: 'enrich',
        properties: {
          name: 'Enrich',
          type: 'BATCH',
          definition: {
            type: 'STL',
            version: '63.0',
            nodes: {
              LOAD: {
                action: 'load',
                parameters: { dataset: { name: '${DataStream.vehicle_stream.dlApiName}', type: 'dataLakeObject' } },
              },
              OUTPUT: {
                action: 'outputD360',
                parameters: { name: '${DataLakeObject.enrichment.apiName}', type: 'dataLakeObject' },
                sources: ['LOAD'],
              },
            },
          },
        },
      },
    ],
  };
  const state = emptyState({ orgId: 'org', instanceUrl: '', targetOrgAlias: 'test', dataSpace: 'default' }, 'lineage');
  const identities = [
    { id: 'conn-1', apiName: 'Vehicle_generated' },
    { id: 'stream-1', apiName: 'Vehicle_vehicle_dlo_generated' },
    { id: 'dlo-1', apiName: 'enrichment__dll' },
    { id: 'transform-1', apiName: 'Enrich' },
  ];
  state.resources = manifest.blocks.map((block, index) => ({
    kind: 'resource',
    type: block.type,
    name: block.name,
    ...identities[index],
    outputs: identities[index],
    dependencies: [],
    intentVersion: 1,
    lastAppliedIntent: structuredClone((block as ResourceBlock).properties),
  }));
  const fields = [
    { name: 'lastServiceDate', label: 'lastServiceDate', dataType: 'DateTime', isPrimaryKey: false },
    { name: 'vehicleId', label: 'vehicleId', dataType: 'Text', isPrimaryKey: true },
    { name: 'KQ_vehicleId', label: 'KQ_vehicleId', dataType: 'Text', isPrimaryKey: false },
  ];
  const stream: Record<string, unknown> = {
    recordId: 'stream-1',
    name: 'Vehicle_vehicle_dlo_generated',
    label: 'Vehicle-vehicle_dlo',
    dataStreamType: 'INGESTAPI',
    dataAccessMode: 'INGEST',
    connectorInfo: { connectorType: 'IngestApi' },
    dataLakeObjectInfo: {
      name: 'Vehicle_vehicle_dlo_generated__dll',
      label: 'Vehicle DLO',
      category: 'Other',
      dataSpaceInfo: [{ name: 'default', label: 'default' }],
      dataLakeFieldInfoRepresentation: fields,
    },
    mappings: [],
    refreshConfig: { refreshMode: 'UPSERT', hasHeaders: false },
  };
  const dlo: Record<string, unknown> = {
    id: 'dlo-1',
    name: 'enrichment__dll',
    label: 'Enrichment',
    category: 'Other',
    dataSpaceInfo: [{ name: 'default', label: 'default' }],
    dataLakeFieldInfoRepresentation: [
      { name: 'vehicleId__c', label: 'Vehicle ID', dataType: 'Text', isPrimaryKey: true },
      { name: 'lastServiceDate__c', label: 'Last Service Date', dataType: 'DateTime' },
      { name: 'DataSource__c', label: 'Data Source', dataType: 'Text', isPrimaryKey: false },
    ],
  };
  const client = new FakeConnectRestClient();
  client.on('GET', '/ssot/connections/conn-1', () => ({
    ...identities[0],
    name: identities[0].apiName,
    label: 'Vehicle',
    connectorType: 'IngestApi',
  }));
  client.on('GET', '/ssot/data-streams/stream-1', () => stream);
  client.on('GET', '/ssot/data-lake-objects/dlo-1', () => ({ dataLakeObjects: [dlo] }));
  client.on('GET', '/ssot/data-transforms/transform-1', () => ({
    id: 'transform-1',
    name: 'Enrich',
    type: 'BATCH',
    definition: {
      type: 'STL',
      version: '68.0',
      nodes: {
        LOAD: {
          action: 'load',
          parameters: { dataset: { name: 'Vehicle_vehicle_dlo_generated__dll', type: 'dataLakeObject' } },
        },
        OUTPUT: {
          action: 'outputD360',
          parameters: { name: 'enrichment__dll', type: 'dataLakeObject' },
          sources: ['LOAD'],
        },
      },
    },
  }));
  return { manifest, state, client, stream, dlo };
}

describe('planning after a partial ingestion apply', () => {
  it('keeps completed resources unchanged and resolves transform outputs from real GET shapes', async () => {
    const { manifest, state, client } = resumedIngestion();
    const before = JSON.stringify(state);
    const plan = await new PlanEngine({
      manifest,
      state,
      graph: DependencyGraph.build(manifest),
      ctx: { client },
    }).compute();
    expect(plan.blockers).to.deep.equal([]);
    expect(plan.summary).to.deep.equal({ create: 0, update: 0, replace: 0, destroy: 0, noOp: 4, total: 4 });
    expect(client.calls).to.have.length(4);
    expect(client.calls.every((request) => request.method === 'GET')).to.equal(true);
    expect(JSON.stringify(state)).to.equal(before);
  });

  for (const change of [
    'stream-type',
    'stream-key',
    'declared-field-label',
    'dlo-type',
    'declared-dlo-name',
    'declared-transform-version',
  ]) {
    it(`still detects a genuine change: ${change}`, async () => {
      const { manifest, state, client, stream, dlo } = resumedIngestion();
      const fields = (stream.dataLakeObjectInfo as { dataLakeFieldInfoRepresentation: Array<Record<string, unknown>> })
        .dataLakeFieldInfoRepresentation;
      const streamProperties = (manifest.blocks[1] as ResourceBlock).properties;
      if (change === 'stream-type') fields[0].dataType = 'Text';
      if (change === 'stream-key') fields[1].isPrimaryKey = false;
      if (change === 'declared-field-label')
        (
          streamProperties.dataLakeObjectInfo as { dataLakeFieldInputRepresentations: Array<Record<string, unknown>> }
        ).dataLakeFieldInputRepresentations[0].label = 'New label';
      if (change === 'dlo-type')
        (dlo.dataLakeFieldInfoRepresentation as Array<Record<string, unknown>>)[1].dataType = 'Text';
      if (change === 'declared-dlo-name') (manifest.blocks[2] as ResourceBlock).properties.name = 'new_enrichment';
      if (change === 'declared-transform-version')
        ((manifest.blocks[3] as ResourceBlock).properties.definition as Record<string, unknown>).version = '64.0';
      const plan = await new PlanEngine({
        manifest,
        state,
        graph: DependencyGraph.build(manifest),
        ctx: { client },
      }).compute();
      const key =
        change === 'declared-transform-version'
          ? 'DataTransform.enrich'
          : change.startsWith('dlo') || change === 'declared-dlo-name'
          ? 'DataLakeObject.enrichment'
          : 'DataStream.vehicle_stream';
      const action = change === 'dlo-type' || change === 'declared-transform-version' ? 'update-in-place' : 'replace';
      expect(plan.changes.find((entry) => entry.key === key)?.action).to.equal(action);
      expect(client.calls.every((request) => request.method === 'GET')).to.equal(true);
    });
  }
});
