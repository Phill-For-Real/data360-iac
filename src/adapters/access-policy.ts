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
import { RestAdapterBase } from './rest-adapter-base.js';
import { AdapterContext, AdapterReadResult, DeletionObservation } from './types.js';
import { collectionPath } from './real-paths.js';

/**
 * A named container for field-level masking/access rules, `/ssot/data-governance/access-policies`
 * (confirmed against the official Connect REST API reference). `name` is the real, client-supplied
 * identifier (not server-generated) -- there's no separate numeric id in practice for this
 * plugin's purposes, so it doubles as both `id` and `apiName`, same pattern as
 * `CalculatedInsight`'s `apiName`.
 *
 * `rules` is intentionally **not** a property here -- the real `PATCH` on this resource only
 * updates `label`/`description` ("To modify rules, use the PUT rules endpoint instead", per the
 * spec); each rule is managed as its own resource by `AccessPolicyRule`, referencing this policy's
 * `name` via `${AccessPolicy.x.apiName}`. This mirrors `DataModelObjectMapping` being modeled
 * separately from `DataModelObject` rather than as a nested property.
 */
export class AccessPolicyAdapter extends RestAdapterBase {
  public constructor() {
    super({
      type: 'AccessPolicy',
      resourcePlural: 'data-governance/access-policies',
      listResponseKey: 'records',
      fieldClassification: {
        name: 'replace',
        label: 'update',
        description: 'update',
      },
      toReadResult: (item): AdapterReadResult => ({
        id: String(item.name),
        apiName: String(item.name),
        properties: item,
      }),
    });
  }

  // eslint-disable-next-line complexity -- fail closed for member errors and complete, scoped pagination evidence.
  public async observeDeletion(ctx: AdapterContext, id: string): Promise<DeletionObservation> {
    try {
      const live = await this.read(ctx, id);
      if (live?.properties.name === id) {
        const status = live.properties.status;
        return typeof status === 'string'
          ? { outcome: status.toUpperCase().includes('DELET') ? 'deleting' : 'present', status }
          : { outcome: 'present' };
      }
    } catch (error) {
      const response = error as { statusCode?: number; status?: number; errorCode?: string; name?: string };
      const status = response?.statusCode ?? response?.status;
      if (status === 404) return { outcome: 'absent' };
      if (status !== undefined) return { outcome: 'unknown' };
      if (!['RESOURCE_NOT_FOUND', 'NOT_FOUND', 'ITEM_NOT_FOUND'].includes(response?.errorCode ?? response?.name ?? ''))
        return { outcome: 'unknown' };
    }
    // SDK errors can omit HTTP status. Prove absence using the complete policy
    // collection instead of guessing from an error message or repeating DELETE.
    const pages = new Set<string>();
    const names = new Set<string>();
    let total: number | undefined;
    let path: string | undefined = collectionPath(this.resourcePlural);
    try {
      while (path) {
        if (
          pages.has(path) ||
          pages.size >= 50 ||
          !/^\/(?:services\/data\/v\d+\.\d+\/)?ssot\/data-governance\/access-policies(?:\?|$)/.test(path)
        )
          return { outcome: 'unknown' };
        pages.add(path);
        // eslint-disable-next-line no-await-in-loop -- each page supplies the next read-only request URL.
        const response: Record<string, unknown> = await ctx.client.request({ method: 'GET', path });
        if (!Array.isArray(response.records)) return { outcome: 'unknown' };
        for (const record of response.records as unknown[]) {
          if (
            !record ||
            typeof record !== 'object' ||
            !('name' in record) ||
            typeof record.name !== 'string' ||
            names.has(record.name)
          )
            return { outcome: 'unknown' };
          if (record.name === id) return { outcome: 'present' };
          names.add(record.name);
        }
        if (response.totalSize !== undefined) {
          if (
            typeof response.totalSize !== 'number' ||
            !Number.isInteger(response.totalSize) ||
            (total !== undefined && total !== response.totalSize)
          )
            return { outcome: 'unknown' };
          total = response.totalSize;
        }
        if (response.nextPageUrl !== undefined && typeof response.nextPageUrl !== 'string')
          return { outcome: 'unknown' };
        path = response.nextPageUrl;
      }
      return total === undefined || total === names.size ? { outcome: 'absent' } : { outcome: 'unknown' };
    } catch {
      return { outcome: 'unknown' };
    }
  }
}
